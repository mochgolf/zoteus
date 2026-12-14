import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { rankObject, querySignals, accept, type Signals } from './evidence-rank.js';
import { checkSource, sourceScope, type Source } from './evidence-sources.js';

export type Variant = 'native' | 'layout' | 'hybrid';
export type Kind = 'formula' | 'table' | 'figure' | 'text';
export interface SearchOptions {
  q: string;
  variant: Variant;
  kind?: Kind;
  limit: number;
  itemKey?: string;
  policy?: 'explore' | 'balanced' | 'strict';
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
  refs: string | null;
  label: string | null;
  focus: string | null;
};

function present(row: EvidenceRow, fixture: boolean) {
  const detail = JSON.parse(row.payload);
  return {
    id: row.id,
    itemKey: row.item,
    attachmentKey: row.attachment,
    sha256: row.sha,
    page: row.page,
    lastPage: row.last_page,
    sourceVerified: true,
    label: row.label,
    link: fixture
      ? undefined
      : `zotero://open-pdf/library/items/${row.attachment}?page=${row.page}`,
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
      meta.get('schema')?.value !== '2' ||
      !['library', 'fixture'].includes(String(meta.get('sourceMode')?.value)) ||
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

const fields = 'e.*, f.refs, f.label, w.body AS focus';
const tables = 'evidence e LEFT JOIN focus f ON e.id=f.id LEFT JOIN vectors w ON f.digest=w.digest';
function isFixture(db: DatabaseSync) {
  return db.prepare("SELECT value FROM meta WHERE key='sourceMode'").get()?.value === 'fixture';
}

function dot(bytes: unknown, query?: number[]) {
  if (!query) return 0;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== query.length * 4)
    throw Error('Incomplete evidence vector or dimension mismatch');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let score = 0;
  for (let i = 0; i < query.length; i++) score += query[i]! * view.getFloat32(i * 4, true);
  if (!Number.isFinite(score)) throw Error('Non-finite evidence similarity');
  return score;
}

type Ranked = { row: EvidenceRow; signals: Signals };
function ranked(
  db: DatabaseSync,
  opts: SearchOptions,
  vector: number[] | undefined,
  allowed: Map<string, Source>,
  page?: number,
) {
  if (opts.mode === 'keyword') vector = undefined;
  else if (!vector?.length || !vector.every(Number.isFinite))
    throw Error('Local embedding unavailable');
  const q = querySignals(opts.q);
  const lex = new Map<string, number>();
  const filter =
    'e.variant=? AND (? IS NULL OR e.kind=?) AND (? IS NULL OR e.page=?) AND (? IS NULL OR e.item=?)';
  const params = [
    opts.variant,
    opts.kind ?? null,
    opts.kind ?? null,
    page ?? null,
    page ?? null,
    opts.itemKey ?? null,
    opts.itemKey ?? null,
  ];
  if (opts.mode !== 'semantic' && q.phrases.length) {
    const match = q.phrases.map((s) => '"' + s + '"').join(' OR ');
    for (const rec of db
      .prepare(
        'SELECT e.id,e.attachment FROM words JOIN evidence e ON e.rowid=words.rowid WHERE words MATCH ? AND ' +
          filter +
          ' ORDER BY rank,e.id',
      )
      .iterate(match, ...params)) {
      if (allowed.has(String(rec.attachment))) lex.set(String(rec.id), lex.size + 1);
    }
  }
  const rows: Ranked[] = [];
  const stmt = db.prepare(
    'SELECT ' +
      fields +
      ',v.vector AS base,w.vector AS focused FROM ' +
      tables +
      ' LEFT JOIN vectors v ON v.digest=e.digest WHERE ' +
      filter,
  );
  for (const record of stmt.iterate(...params)) {
    const { base, focused, ...data } = record;
    const row = data as EvidenceRow;
    const source = allowed.get(row.attachment);
    if (!source || row.sha !== source.sha || row.item !== source.item) continue;
    const lexicalRank = lex.get(row.id) ?? 0;
    const bodyCos = dot(base, vector);
    const focusCos = row.kind === 'text' ? bodyCos : dot(focused, vector);
    const signals = rankObject({ ...row, bodyCos, focusCos, lexicalRank }, q, opts.mode);
    if (
      opts.mode === 'keyword' &&
      !lexicalRank &&
      !signals.coverage &&
      !signals.selfCoverage &&
      !signals.exactLabel
    )
      continue;
    rows.push({ row, signals });
  }
  return rows.sort((a, b) => b.signals.score - a.signals.score || a.row.id.localeCompare(b.row.id));
}

function peer(other: EvidenceRow) {
  const value = JSON.parse(other.payload);
  const s = String(value.latex || value.caption || value.raw || '');
  return {
    id: other.id,
    box: value.box,
    label: s.length <= 160 ? s : s.slice(0, 125) + ' … ' + s.slice(-30),
  };
}

export function searchEvidence(
  db: DatabaseSync,
  opts: SearchOptions,
  vector: number[] | undefined,
  root: string,
) {
  const scope = sourceScope(db, root, opts.variant, opts.itemKey);
  const fixture = isFixture(db);
  const groups = new Map<string, Ranked[]>();
  for (const candidate of ranked(db, opts, vector, scope.allowed)) {
    const { row } = candidate;
    const page = row.attachment + '/' + row.page;
    const group = groups.get(page);
    if (group) group.push(candidate);
    else groups.set(page, [candidate]);
  }
  const pages = [...groups.values()];
  const first = pages[0]?.[0]?.signals;
  const accepted = first && accept(first, pages[1]?.[0]?.signals, opts);
  const hits = (accepted ? pages : []).slice(0, opts.limit).flatMap((group) => {
    const { row, signals } = group[0]!;
    if (opts.policy !== 'explore' && signals.contradicted) return [];
    const others = group.slice(1).filter((x) => x.row.kind === row.kind && row.kind !== 'text');
    return [
      {
        ...present(row, fixture),
        score: signals.score,
        similarity: signals.similarity,
        references: JSON.parse(row.refs ?? '[]').slice(0, 1),
        samePage: others.slice(0, 3).map((x) => peer(x.row)),
        moreOnPage: others.length > 3,
      },
    ];
  });
  return {
    hits,
    attachments: scope.allowed.size,
    indexed: scope.indexed,
    excluded: scope.excluded,
    fixture,
    decision: hits.length
      ? 'candidates'
      : !scope.allowed.size
        ? 'no_verified_sources'
        : 'insufficient_evidence',
    policy: opts.policy ?? 'balanced',
  };
}

export function getEvidence(
  db: DatabaseSync,
  id: string,
  inline: boolean,
  root: string,
  q?: string,
  vector?: number[],
) {
  const row = db.prepare('SELECT ' + fields + ' FROM ' + tables + ' WHERE e.id=?').get(id) as
    | EvidenceRow
    | undefined;
  if (!row) return undefined;
  const src = db
    .prepare('SELECT * FROM sources WHERE attachment=?')
    .get(row.attachment) as unknown as Source | undefined;
  if (!src || row.sha !== src.sha || row.item !== src.item || checkSource(root, src) !== 'verified')
    throw Error(
      'Source missing, changed or unavailable. Rebuild the local snapshot before reading this object.',
    );
  let neighbors: EvidenceRow[] = [];
  if (row.kind !== 'text') {
    neighbors = q
      ? ranked(
          db,
          { q, kind: row.kind, variant: row.variant, limit: 12, mode: 'auto', itemKey: row.item },
          vector,
          new Map([[src.attachment, src]]),
          row.page,
        )
          .filter((x) => x.row.id !== id)
          .map((x) => x.row)
      : (db
          .prepare(
            'SELECT * FROM evidence WHERE attachment=? AND item=? AND sha=? AND variant=? AND page=? AND kind=? AND id<>? ORDER BY rowid LIMIT 13',
          )
          .all(
            row.attachment,
            row.item,
            row.sha,
            row.variant,
            row.page,
            row.kind,
            id,
          ) as EvidenceRow[]);
  }
  const result = {
    ...present(row, isFixture(db)),
    detail: JSON.parse(row.payload),
    body: row.body,
    references: JSON.parse(row.refs ?? '[]'),
    samePage: neighbors.slice(0, 12).map(peer),
    moreOnPage: neighbors.length > 12,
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
