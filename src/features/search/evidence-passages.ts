import type { DatabaseSync } from 'node:sqlite';
import { BM25Index } from './bm25.js';
import { findSection, type Passage } from '../fulltext/passages.js';
import { sourceScope } from './evidence-sources.js';
import { openEvidence } from './evidence.js';
import type { ToolContext } from '../../registry/registry.js';

interface Native {
  id: string;
  body: string;
  page: number;
  last_page: number;
  vector: Uint8Array;
}
function nativeRows(db: DatabaseSync, attachment: string, sha: string) {
  return db
    .prepare(
      "SELECT e.id,e.body,e.page,e.last_page,v.vector FROM evidence e JOIN vectors v USING(digest) WHERE e.variant='native' AND e.attachment=? AND e.sha=? ORDER BY e.rowid",
    )
    .all(attachment, sha) as unknown as Native[];
}
function similarity(bytes: Uint8Array, vec: number[]) {
  if (bytes?.byteLength !== vec.length * 4 || !vec.length)
    throw Error('Snapshot query dimension mismatch');
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += data.getFloat32(4 * i, true) * vec[i]!;
  if (!Number.isFinite(sum)) throw Error('Invalid snapshot vector');
  return sum;
}

/** Both pools span the whole attachment. A lexical miss never gates semantic retrieval. */
function fused(rows: Native[], query: string, vector: number[], limit: number) {
  const bm = new BM25Index();
  rows.forEach((r, i) => bm.addDoc(String(i), r.body));
  const lex = bm.search(query, limit);
  const sem = rows
    .map((r, i) => ({ i, cos: similarity(r.vector, vector) }))
    .sort((a, b) => b.cos - a.cos)
    .slice(0, limit);
  const result = new Map<
    number,
    { i: number; score: number; wordRank?: number; vectorRank?: number }
  >();
  for (const [k, ids] of [
    ['vectorRank', sem.map((x) => x.i)],
    ['wordRank', lex.map((x) => Number(x.id))],
  ] as const) {
    ids.forEach((i, j) => {
      const entry = result.get(i) ?? { i, score: 0 };
      entry.score += 1 / (61 + j);
      entry[k] = j + 1;
      result.set(i, entry);
    });
  }
  return [...result.values()]
    .sort((a, b) => b.score - a.score)
    .map((x) => ({ ...x, row: rows[x.i]! }));
}

/** Map whitespace-folded chunks back to offsets in the actual text returned by Zotero. */
function offsets(text: string, rows: Native[]) {
  const positions: number[] = [];
  const parts: string[] = [];
  for (const m of text.matchAll(/\S+/g)) {
    if (parts.length) {
      parts.push(' ');
      positions.push(m.index - 1);
    }
    parts.push(m[0]);
    for (let j = 0; j < m[0].length; j++) positions.push(m.index + j);
  }
  const flat = parts.join('');
  let prev = -1;
  return rows.map((r) => {
    const ix = flat.indexOf(r.body, prev + 1);
    if (ix < 0) throw Error('Full text and evidence snapshot do not align');
    prev = ix;
    return { charStart: positions[ix]!, charEnd: positions[ix + r.body.length - 1]! + 1 };
  });
}

export async function snapshotPassages(
  ctx: ToolContext,
  item: string | undefined,
  attachment: string,
  content: string,
  query: string,
  max: number,
): Promise<Passage[] | undefined> {
  const { config, search } = ctx;
  if (
    !item ||
    !config.evidencePath ||
    ctx.remoteCaller ||
    ctx.zoteroUserId !== undefined ||
    !config.readOnly ||
    config.local !== 'on' ||
    config.embeddings !== 'local' ||
    search.embedderConfigured !== 'local'
  )
    return;
  const load = () => {
    const db = openEvidence(config.evidencePath!, search.embedderId);
    try {
      if (db.prepare("SELECT value FROM meta WHERE key='sourceMode'").get()?.value !== 'library')
        return;
      const src = sourceScope(db, config.zoteroDataDir, 'native', item).allowed.get(attachment);
      if (!src) return;
      return nativeRows(db, attachment, src.sha);
    } finally {
      db.close();
    }
  };
  const rows = load();
  if (!rows?.length) return;
  const indices = offsets(content, rows);
  const [v] = await search.embed([query], 'query');
  if (!v) throw Error('Missing query embedding');
  return fused(rows, query, v, Math.max(20, max * 4))
    .slice(0, max)
    .map(({ row, i, score, wordRank, vectorRank }) => {
      const { charStart, charEnd } = indices[i]!;
      return {
        text: content.slice(charStart, charEnd),
        charStart,
        charEnd,
        section: findSection(content, charStart),
        page: row.page,
        lastPage: row.last_page,
        pageStatus: 'exact',
        score,
        evidenceId: row.id,
        wordRank,
        vectorRank,
      };
    });
}

export function contextPassages(
  db: DatabaseSync,
  src: { attachment: string; sha: string; page: number; body: string },
  q: string,
  vector: number[] | undefined,
  limit: number,
) {
  const rows = nativeRows(db, src.attachment, src.sha);
  const rank = vector ? fused(rows, q, vector, 20).map((r) => r.row) : [];
  const nearby = rows.filter((r) => r.page <= src.page + 1 && r.last_page >= src.page - 2);
  const keyTerms = new Set(src.body.toLowerCase().match(/[a-z]{5,}/g) ?? []);
  const weight = (s: string) =>
    (s.toLowerCase().match(/[a-z]{5,}/g) ?? []).filter((t) => keyTerms.has(t)).length;
  const rules =
    /(?:defin(?:e[ds]?|ition)|defined as|measured|averag(?:e|ed)|criterion|criteria|only when|excluded|restricted to|subject to|success(?:ful)?|where |denote[sd]? |仅当|定义|排除)/i;
  const definition = rows
    .filter((r) => rules.test(r.body) && weight(r.body) > 1)
    .sort((a, b) => weight(b.body) - weight(a.body));
  const byPage = nearby.sort((a, b) => weight(b.body) - weight(a.body));
  const ordered = [
    rank[0],
    definition[0],
    byPage[0],
    rank[1],
    definition[1],
    ...rank,
    ...definition,
    ...byPage,
  ];
  const context = [];
  const seen = new Set<string>();
  for (const r of ordered) {
    if (!r || seen.has(r.id)) continue;
    seen.add(r.id);
    const index = rows.indexOf(r);
    const end = rows[index + 1];
    const continuation =
      end && end.page <= r.last_page + 1 && !/[.!?。]$/.test(r.body) && r.last_page > r.page
        ? end
        : undefined;
    context.push({
      id: r.id,
      page: r.page,
      lastPage: r.last_page,
      pageStatus: 'exact',
      relation: 'inferred',
      reason: rules.test(r.body) ? 'possible_definition_or_condition' : 'related_passage',
      text: r.body,
      ...(continuation ? { continuationId: continuation.id } : {}),
    });
  }
  return { passages: context.slice(0, limit), truncated: context.length > limit };
}
