import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { DEFAULT_PRECISE_MAX_BYTES } from '../fulltext/pdf-pages.js';
import { getEvidence } from './evidence.js';
import { guidance, packet, type ReadPlan } from './evidence-packet.js';
import { verifiedPdf, type Source } from './evidence-sources.js';
import { literalRequest, namedPanel } from './evidence-constraints.js';
import { wrongAddress } from './evidence-adaptive.js';
import { verifyObject } from './scientific.js';

export const pdfRequest = z.discriminatedUnion('op', [
  z.object({ op: z.literal('info') }).strict(),
  z
    .object({
      op: z.literal('pages'),
      pages: z.array(z.number().int().min(1).max(100000)).min(1).max(4),
    })
    .strict(),
  z.object({ op: z.literal('search'), query: z.string().trim().min(1).max(512) }).strict(),
  z.object({ op: z.literal('chart') }).strict(),
]);
type Request = z.infer<typeof pdfRequest>;

function run(command: string, header: object, bytes: Uint8Array) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const child = execFile(
      command,
      [],
      {
        timeout: 30000,
        killSignal: 'SIGKILL',
        maxBuffer: 512 * 1024,
        env: {
          HOME: process.env.HOME,
          PATH: '/usr/bin:/bin',
          LANG: 'C.UTF-8',
          PDF_MCP_CUDA: '0',
          CUDA_VISIBLE_DEVICES: '',
          HIP_VISIBLE_DEVICES: '',
          ROCR_VISIBLE_DEVICES: '',
          NVIDIA_VISIBLE_DEVICES: 'void',
          HF_HUB_OFFLINE: '1',
        },
      },
      (e, stdout) => {
        if (e) return reject(e);
        try {
          resolve(JSON.parse(stdout));
        } catch (err) {
          reject(err);
        }
      },
    );
    child.stdin?.on('error', reject);
    child.stdin?.write(JSON.stringify(header) + '\n');
    child.stdin?.end(bytes);
  });
}

// No caller-provided filesystem locations, subcommands or environment variables.
// Even the worker receives only bytes, never a Zotero path.
export async function pdfRead(
  db: DatabaseSync,
  root: string,
  id: string,
  req: Request,
  options: ReadPlan & { forCitation?: boolean },
) {
  const gap = (reason: string) => packet({ state: 'gap', reason, id, next: guidance });
  const command = process.env.ZOTEUS_PDF_BRIDGE;
  if (!command || !isAbsolute(command)) return gap('bridge_disabled');
  if (typeof id !== 'string' || options.region || (options.panel && req.op !== 'chart'))
    return gap('invalid_target');
  const attachment = /^[A-Z0-9]{8}$/.test(id);
  let data;
  try {
    data = attachment ? undefined : getEvidence(db, id, false, root)?.result;
  } catch {
    return gap('source_unverified');
  }
  if (!attachment && !data) return gap('not_indexed');
  const src = db
    .prepare('SELECT * FROM sources WHERE attachment=?')
    .get(data?.attachmentKey ?? id) as unknown as Source | undefined;
  if (!src || (data && (data.sha256 !== src.sha || data.itemKey !== src.item)))
    return gap('source_unverified');
  const q = literalRequest(options.q ?? '', options.required);
  const detail = literalRequest(options.detailQuery ?? '', q.required);
  let target;
  if (req.op === 'chart') {
    if (
      !data ||
      data.kind !== 'figure' ||
      !data.label ||
      data.variant !== 'hybrid' ||
      data.citationWarning ||
      !data.geometry?.captionBox
    )
      return gap('unverified_figure');
    const panel = options.panel ?? namedPanel(q.q) ?? namedPanel(detail.q);
    if (new Set([options.panel, namedPanel(q.q), namedPanel(detail.q)].filter(Boolean)).size > 1)
      return gap('address_mismatch');
    if ([q.q, detail.q].some((s) => wrongAddress(s, data.kind, data.label)))
      return gap('address_mismatch');
    if (
      verifyObject(data.detail, { required: detail.required, cell: options.cell, panel }).status ===
      'insufficient'
    )
      return gap('unmet_conditions');
    const neighbors = db
      .prepare(
        "SELECT payload FROM evidence WHERE variant='hybrid' AND kind='figure' AND attachment=? AND sha=? AND page=? AND id<>?",
      )
      .all(src.attachment, src.sha, data.page, id)
      .map((r) => JSON.parse(String(r.payload)).box);
    target = {
      page: data.page,
      box: data.box,
      parts: data.detail.parts,
      panel,
      neighbors,
    };
  } else if (options.forCitation || options.cell || detail.required?.length) {
    return gap('page_cannot_verify_object_conditions');
  }
  let bytes;
  try {
    bytes = verifiedPdf(root, src, DEFAULT_PRECISE_MAX_BYTES);
    if (!bytes) return gap('unverified_or_oversize_pdf');
  } catch {
    return gap('unverified_or_oversize_pdf');
  }
  try {
    const result = await run(
      command,
      { ...req, target, sha256: src.sha, attachment: src.attachment },
      bytes,
    );
    if (result.sha256 !== src.sha || result.attachmentKey !== src.attachment)
      return gap('bridge_failed');
    return packet({
      ...result,
      itemKey: src.item,
      id: data?.id,
      page: target?.page,
      label: target ? data?.label : undefined,
      panel: target?.panel,
      citable: false,
      ...(result.state === 'gap' ? { next: guidance } : {}),
    });
  } catch {
    return gap('bridge_failed');
  }
}
