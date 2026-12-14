import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { rrf } from './index-manager.js';
import { tokenize } from './tokenize.js';

export type Variant = 'native' | 'layout' | 'hybrid';
export type Kind = 'formula' | 'table' | 'figure' | 'text';
export interface SearchOptions {
  q: string;
  variant: Variant;
  kind?: Kind;
  limit: number;
  mode: 'auto' | 'semantic' | 'keyword';
}

type EvidenceRow = {
  id: string;
  item: string;
  attachment: string;
  sha: string;
  page: number;
  last_page: number;
  kind: Kind;
  variant: Variant;
  body: string;
  payload: string;
};

function present(row: EvidenceRow) {
  const detail = JSON.parse(row.payload);
  return {
    id: row.id,
    itemKey: row.item,
    attachmentKey: row.attachment,
    sha256: row.sha,
    page: row.page,
    lastPage: row.last_page,
    link: `zotero://open-pdf/library/items/${row.attachment}?page=${row.page}`,
    variant: row.variant,
    kind: row.kind,
    parser: detail.parser ?? 'Zotero',
    box: detail.box,
    caption: detail.caption,
    snippet: row.body.slice(0, 480),
  };
}

// This is a small-library, read-only snapshot. Candidate vectors already have unit norm.
// Keep the connection scoped to one call so an atomic replacement never mixes snapshots.
export function openEvidence(path: string, model: string | undefined) {
  const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new sqlite.DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    const meta = db.prepare('SELECT value FROM meta WHERE key = ?');
    if (
      !model ||
      meta.get('embedder')?.value !== model ||
      meta.get('schema')?.value !== '1' ||
      meta.get('ready')?.value !== '1'
    ) {
      throw Error('Evidence snapshot missing, incomplete or incompatible with the current model.');
    }
    return db;
  } catch (e) {
    db.close();
    throw e;
  }
}

export function searchEvidence(db: DatabaseSync, opts: SearchOptions, vector?: number[]) {
  const filter = 'e.variant = ? AND (? IS NULL OR e.kind = ?)';
  const params = [opts.variant, opts.kind ?? null, opts.kind ?? null];
  const pool = Math.max(40, 5 * opts.limit);
  const lists: Array<Array<{ id: string }>> = [];
  const tokens = [...new Set(tokenize(opts.q))].slice(0, 48);
  if (opts.mode !== 'semantic' && tokens.length) {
    const match = tokens.map((t) => '"' + t + '"').join(' OR ');
    lists.push(
      db
        .prepare(
          `SELECT e.id FROM words JOIN evidence e ON e.rowid=words.rowid
       WHERE words MATCH ? AND ${filter} ORDER BY rank,e.id LIMIT ?`,
        )
        .all(match, ...params, pool) as { id: string }[],
    );
  }
  if (opts.mode !== 'keyword') {
    if (!vector?.length || !vector.every(Number.isFinite))
      throw Error('Local embedding unavailable');
    const stmt = db.prepare(
      `SELECT e.id,v.vector FROM evidence e JOIN vectors v ON v.digest=e.digest WHERE ${filter}`,
    );
    const scores: Array<{ id: string; score: number }> = [];
    for (const row of stmt.iterate(...params)) {
      const b = row.vector;
      if (!(b instanceof Uint8Array) || b.byteLength !== vector.length * 4) {
        throw Error('Incomplete evidence vector or dimension mismatch');
      }
      const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
      let score = 0;
      for (let i = 0; i < vector.length; ++i) score += vector[i]! * view.getFloat32(i * 4, true);
      scores.push({ id: String(row.id), score });
    }
    scores.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    lists.push(scores.slice(0, pool));
  }
  const read = db.prepare('SELECT * FROM evidence WHERE id=?');
  const hits = [];
  const seen = new Set<string>();
  for (const { id, score } of rrf(lists)) {
    const row = read.get(id) as EvidenceRow;
    const page = row.attachment + '/' + row.page;
    if (seen.has(page)) continue;
    seen.add(page);
    hits.push({ ...present(row), score });
    if (hits.length >= opts.limit) break;
  }
  return hits;
}

export function getEvidence(db: DatabaseSync, id: string, inline: boolean) {
  const row = db.prepare('SELECT * FROM evidence WHERE id=?').get(id) as EvidenceRow | undefined;
  if (!row) return undefined;
  // Let a reader navigate a page of adjacent equations without changing search ranks.
  // Bound both the number of alternatives and the text returned for each one.
  const neighbors =
    row.kind === 'text'
      ? []
      : db
          .prepare(
            `SELECT id,payload FROM evidence
       WHERE attachment=? AND sha=? AND variant=? AND page=? AND kind=? AND id<>?
       ORDER BY rowid LIMIT 13`,
          )
          .all(row.attachment, row.sha, row.variant, row.page, row.kind, id);
  const samePage = neighbors.slice(0, 12).map((other) => {
    const value = JSON.parse(String(other.payload));
    const s = String(value.latex || value.caption || value.raw || '');
    return {
      id: String(other.id),
      box: value.box,
      label: s.length <= 160 ? s : s.slice(0, 125) + ' … ' + s.slice(-30),
    };
  });
  const result = {
    ...present(row),
    detail: JSON.parse(row.payload),
    body: row.body,
    samePage,
    moreOnPage: neighbors.length > samePage.length,
  };
  const bytes = inline
    ? db
        .prepare(
          'SELECT c.png FROM crops c JOIN evidence e ON e.crop=c.id WHERE e.id=? AND length(c.png)<=3145728',
        )
        .get(id)?.png
    : undefined;
  return {
    result,
    png: bytes instanceof Uint8Array ? Buffer.from(bytes).toString('base64') : undefined,
  };
}
