import { createHash } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export interface Source {
  attachment: string;
  item: string;
  filename: string;
  sha: string;
}
const verified = new Map<string, string>();
type State = 'verified' | 'missing' | 'changed' | 'unavailable';

// Only trust operator-selected stored attachments. The cache stores fingerprints,
// never PDF contents. Check ctime and inode too, even if the mtime was restored.
export function checkSource(root: string, src: Source): State {
  const { filename, attachment, sha } = src;
  if (
    !/^[A-Z0-9]{8}$/.test(attachment) ||
    !/^[^/\\\0]+\.pdf$/i.test(filename) ||
    !/^[0-9a-f]{64}$/.test(sha) ||
    !root
  )
    return 'unavailable';
  try {
    const path = join(realpathSync(root), 'storage', attachment, filename);
    if (realpathSync(path) !== path) return 'unavailable';
    const before = lstatSync(path, { bigint: true });
    if (!before.isFile()) return 'unavailable';
    const stamp = (s: typeof before) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs, sha].join('/');
    const key = stamp(before);
    if (verified.get(path) === key) return 'verified';
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (stamp(fstatSync(fd, { bigint: true })) !== key) return 'changed';
      const hash = createHash('sha256');
      const buf = Buffer.allocUnsafe(128 * 1024);
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, null);
        if (!n) break;
        hash.update(buf.subarray(0, n));
      }
      if (hash.digest('hex') !== sha || stamp(lstatSync(path, { bigint: true })) !== key)
        return 'changed';
      if (verified.size >= 1024) verified.clear();
      verified.set(path, key);
      return 'verified';
    } finally {
      closeSync(fd);
    }
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unavailable';
  }
}

export function sourceScope(db: DatabaseSync, root: string, variant: string, item?: string) {
  const rows = db
    .prepare(
      'SELECT s.* FROM sources s JOIN complete USING(attachment) WHERE variant=? AND (? IS NULL OR item=?)',
    )
    .all(variant, item ?? null, item ?? null) as unknown as Source[];
  const allowed = new Map<string, Source>();
  const excluded = { missing: 0, changed: 0, unavailable: 0 };
  for (const src of rows) {
    const state = checkSource(root, src);
    if (state === 'verified') allowed.set(src.attachment, src);
    else excluded[state]++;
  }
  return { allowed, excluded, indexed: rows.length };
}

/** Decode only the exact bytes that were validated. Never accept a path from an MCP caller. */
export function verifiedPdf(root: string, src: Source, max: number) {
  if (checkSource(root, src) !== 'verified') throw Error('Unverified PDF source');
  const path = join(realpathSync(root), 'storage', src.attachment, src.filename);
  if (realpathSync(path) !== path) throw Error('Unexpected PDF path');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw Error('Unverified PDF source');
    if (stat.size > max) return undefined;
    const bytes = Buffer.alloc(stat.size);
    for (let at = 0; at < bytes.length; ) {
      const n = readSync(fd, bytes, at, bytes.length - at, null);
      if (!n) throw Error('PDF changed during read');
      at += n;
    }
    if (createHash('sha256').update(bytes).digest('hex') !== src.sha)
      throw Error('PDF content changed');
    return new Uint8Array(bytes);
  } finally {
    closeSync(fd);
  }
}
