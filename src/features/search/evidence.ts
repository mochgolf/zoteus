import {
  attribution,
  descriptiveQuery,
  evidenceReranker,
  type VisualScores,
} from './evidence-adaptive.js';
import { verifyObject, locator, type EvidenceCheck } from './scientific.js';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { rankObject, querySignals, accept, type Signals } from './evidence-rank.js';
import { checkSource, sourceScope, type Source } from './evidence-sources.js';

export type Variant = 'native' | 'layout' | 'hybrid';
export type Kind = 'formula' | 'table' | 'figure' | 'text';
export interface SearchOptions extends EvidenceCheck {
  q: string;
  variant: Variant;
  kind?: Kind;
  limit: number;
  itemKey?: string;
  policy?: 'explore' | 'balanced' | 'strict';
  mode: 'auto' | 'semantic' | 'keyword';
  pictures?: VisualScores;
  rerank?: boolean;
  reviewAlternative?: boolean;
  pointers?: boolean;
  unresolved?: Set<string>;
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
  shortText?: string;
};

type PageObject = {
  label?: string;
  expression?: string;
  box?: number[];
  geometry?: { captionBox?: number[]; parentId?: string };
};
function rectangle(b?: number[]): b is number[] {
  return !!b && b.length === 4 && b.every(Number.isFinite) && b[0]! < b[2]! && b[1]! < b[3]!;
}
// Share only source facts, within a verified read-only snapshot. Never
// cache a ranking or a decision about a user's question.
const pagesBySnapshot = new WeakMap<DatabaseSync, Map<string, PageObject[]>>();
function onPage(db: DatabaseSync, row: EvidenceRow) {
  const pages = pagesBySnapshot.get(db) ?? new Map<string, PageObject[]>();
  pagesBySnapshot.set(db, pages);
  const key = JSON.stringify([row.variant, row.attachment, row.sha, row.page, row.kind]);
  let objects = pages.get(key);
  if (!objects) {
    objects = db
      .prepare(
        'SELECT e.payload,f.label FROM evidence e LEFT JOIN focus f ON e.id=f.id WHERE e.variant=? AND e.attachment=? AND e.sha=? AND e.page=? AND e.kind=?',
      )
      .all(row.variant, row.attachment, row.sha, row.page, row.kind)
      .map((r) => {
        const { box, geometry, latex, raw } = JSON.parse(String(r.payload));
        return {
          box,
          geometry,
          label: r.label ? String(r.label) : undefined,
          expression: row.kind === 'formula' ? latex || raw : undefined,
        };
      });
    pages.set(key, objects);
  }
  return objects;
}
function sharedCaption(db: DatabaseSync, row: EvidenceRow, detail: PageObject) {
  const a = detail.box,
    caption = detail.geometry?.captionBox;
  if (!rectangle(a) || !rectangle(caption)) return false;
  const tables = onPage(db, row);
  return tables.some(({ box: b, geometry: g }) => {
    if (
      !rectangle(b) ||
      !rectangle(g?.captionBox) ||
      !caption.every((v, i) => v === g.captionBox![i])
    )
      return false;
    if (g.parentId && g.parentId === detail.geometry?.parentId) return false;
    return a[2]! <= b[0]! || b[2]! <= a[0]! || a[3]! <= b[1]! || b[3]! <= a[1]!;
  });
}

// A crop with another labelled formula inside cannot establish which line
// supplied a value. Check the same source snapshot even on a direct ID read.
function sharedDisplay(db: DatabaseSync, row: EvidenceRow, box?: number[]) {
  if (row.kind !== 'formula' || !row.label || !rectangle(box)) return false;
  for (const { box: b, label } of onPage(db, row)) {
    if (!label || row.label === label || !rectangle(b)) continue;
    // A larger display encloses the centre and vertical extent of another
    // numbered line. The rightmost label can extend beyond the wider crop.
    const x = (b[0]! + b[2]!) / 2;
    if (box[0]! <= x && x <= box[2]! && box[1]! <= b[1]! && box[3]! >= b[3]!) return true;
  }
  return false;
}

function coordinates(detail: { box?: number[]; bodyBox?: number[]; numberBox?: number[] }) {
  const { box, bodyBox, numberBox } = detail;
  return { box, ...(bodyBox && numberBox ? { bodyBox, numberBox } : {}) };
}

function present(db: DatabaseSync, row: EvidenceRow, fixture: boolean, addressed = false) {
  const detail = JSON.parse(row.payload);
  if (row.kind === 'table' && sharedCaption(db, row, detail)) detail.geometry.sharedCaption = true;
  if (sharedDisplay(db, row, detail.box))
    detail.geometry = { ...detail.geometry, sharedDisplay: true };
  const eligibility = attribution(row.kind, row.label, row.body, detail.geometry, {
    page: row.page,
    addressed,
  });
  return {
    id: row.id,
    itemKey: row.item,
    attachmentKey: row.attachment,
    sha256: row.sha,
    page: row.page,
    lastPage: row.last_page,
    sourceVerified: true,
    pageStatus: 'exact' as const,
    parseStatus:
      row.kind === 'text'
        ? 'text'
        : eligibility.citationWarning ||
            detail.grid?.some(
              (r: string[]) => r.length !== detail.grid[0]?.length || r.some((c) => !c?.trim()),
            ) ||
            /matrix|array/.test(detail.latex ?? '')
          ? 'needs_review'
          : 'machine_extracted',
    claimStatus: 'unverified' as const,
    ...eligibility,
    label: row.label,
    link: fixture
      ? undefined
      : `zotero://open-pdf/library/items/${row.attachment}?page=${row.page}`,
    variant: row.variant,
    kind: row.kind,
    parser: detail.parser ?? 'Zotero',
    ...coordinates(detail),
    caption: detail.caption,
    ...(detail.parts?.length ? { panels: detail.parts.map((v: { name: string }) => v.name) } : {}),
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
const byScore = (a: Ranked, b: Ranked) =>
  b.signals.score - a.signals.score || a.row.id.localeCompare(b.row.id);
// A conditioned object outside the existing close-alternative window is
// still discoverable, but cannot silently replace a strong topic match.
const closeAlternative = 0.095;

function ranked(
  db: DatabaseSync,
  opts: SearchOptions,
  vector: number[] | undefined,
  allowed: Map<string, Source>,
  page?: number,
) {
  if (opts.mode === 'keyword' || opts.pictures) vector = undefined;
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
  const grounded =
    opts.variant === 'hybrid' &&
    db.prepare("SELECT value FROM meta WHERE key='grounding'").get()?.value === '1';
  const rows: Ranked[] = [];
  const stmt = db.prepare(
    'SELECT ' +
      fields +
      (grounded ? ',z.vector AS anchor,z.body AS shortText' : '') +
      ',v.vector AS base,w.vector AS focused FROM ' +
      tables +
      (grounded
        ? ' LEFT JOIN anchors a ON a.id=e.id LEFT JOIN vectors z ON z.digest=a.digest'
        : '') +
      ' LEFT JOIN vectors v ON v.digest=e.digest WHERE ' +
      filter,
  );
  for (const record of stmt.iterate(...params)) {
    const { base, focused, anchor, ...data } = record;
    const row = data as EvidenceRow;
    const source = allowed.get(row.attachment);
    if (!source || row.sha !== source.sha || row.item !== source.item) continue;
    const lexicalRank = lex.get(row.id) ?? 0;
    const bodyCos = dot(base, vector);
    const focusCos = row.kind === 'text' ? bodyCos : dot(focused, vector);
    const anchorCos = anchor && vector ? dot(anchor, vector) : undefined;
    const siblings =
      row.kind === 'formula' && q.operations.some((op) => op === 'leftNode' || op === 'rightNode')
        ? onPage(db, row)
        : undefined;
    const signals = rankObject(
      { ...row, bodyCos, focusCos, anchorCos, lexicalRank, siblings },
      q,
      opts.mode,
    );
    if (opts.pictures) {
      const pic = opts.pictures.get(row.id);
      if (!pic || pic.sha !== row.sha || !Number.isFinite(pic.score)) continue;
      signals.score = pic.score;
      signals.similarity = pic.score;
    }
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
  return rows.sort(byScore);
}

function peer(other: EvidenceRow) {
  const value = JSON.parse(other.payload);
  const s = String(value.latex || value.caption || value.raw || '');
  return {
    id: other.id,
    ...coordinates(value),
    label: s.length <= 160 ? s : s.slice(0, 125) + ' … ' + s.slice(-30),
  };
}

// Seed papers from the first six usable objects, then let those papers
// share the remaining comparisons in score order. Warnings stay visible
// to the caller but consume no cross-encoder slots.
function reviewPool(db: DatabaseSync, ranks: Ranked[], budget: number) {
  const fixture = isFixture(db);
  const pool: Ranked[] = [];
  const documents = new Set<string>();
  for (const candidate of ranks) {
    const { row, signals } = candidate;
    if (signals.contradicted || (pool.length >= 6 && !documents.has(row.attachment))) continue;
    if (present(db, row, fixture).citationWarning) continue;
    documents.add(row.attachment);
    pool.push(candidate);
    if (pool.length === budget) break;
  }
  return pool;
}

// Treat a comparator as an independent order, not as a calibrated probability.
// Nominate a challenger at the existing frontier. The primary stays visible;
// ties in the comparator retain retrieval order. No score exceeds the original
// leader and no unrelated object's score changes.
export function nomination(scores: number[]) {
  if (!scores.length || !scores.every(Number.isFinite)) throw Error('Invalid reranker output');
  return scores.indexOf(Math.max(...scores));
}

function comparisonText(db: DatabaseSync, row: EvidenceRow) {
  const ref = JSON.parse(row.refs ?? '[]')[0]?.text;
  const title =
    (row.kind === 'figure' || row.kind === 'table') &&
    db.prepare('SELECT value FROM meta WHERE key=?').get('heading/' + row.attachment)?.value;
  const detail = JSON.parse(row.payload);
  const local = row.shortText || row.focus || row.body;
  const pieces =
    title && row.shortText ? [title, local, ref] : [detail.caption, ref?.slice(0, 165), local];
  return pieces.filter(Boolean).join(' ').slice(0, 400);
}

function preserves(current: Ranked, challenger: Ranked) {
  return current.signals.operations.every((op) => challenger.signals.operations.includes(op));
}

// Review the same kind of ambiguity in either scope. Review only orders
// candidates; admission and provenance are decided from the original ranking.
export async function adaptiveSearch(
  db: DatabaseSync,
  opts: SearchOptions,
  vector: number[] | undefined,
  root: string,
) {
  const rerank = evidenceReranker();
  if (
    !rerank ||
    opts.rerank === false ||
    (opts.kind !== 'figure' && !opts.pointers && opts.rerank !== true) ||
    opts.pictures ||
    opts.mode !== 'auto' ||
    opts.variant !== 'hybrid' ||
    opts.required?.length ||
    opts.cell ||
    opts.panel ||
    !descriptiveQuery(opts.q)
  )
    return searchEvidence(db, opts, vector, root);
  const scope = sourceScope(db, root, opts.variant, opts.itemKey);
  const ranks = ranked(db, opts, vector, scope.allowed);
  const initial = searchEvidence(db, opts, vector, root, ranks);
  const shortlist = ranks.slice(0, 5);
  const fixture = isFixture(db);
  const warned = shortlist.filter(({ row }) => present(db, row, fixture).citationWarning);
  const blocked = warned.length > 0 && shortlist.length - warned.length < 2;
  const [first, second] = ranks;
  const admitted = initial.hits[0];
  // Cross-document discovery already has an admitted subject. Do not
  // turn an optional local comparison into a second admission policy.
  const searchDocument = !!opts.itemKey && !!opts.kind && opts.kind !== 'text';
  const compare =
    opts.pointers &&
    (opts.kind === 'formula' || opts.rerank !== true) &&
    (searchDocument || opts.kind !== 'figure' || blocked);
  if (!compare) {
    // Preserve the existing pointwise route for page search and figure
    // discovery. Each bonus depends only on this query and object.
    const top = ranks.filter((x) => !x.signals.contradicted).slice(0, 5);
    if (top.length < 2) return initial;
    const logits = await rerank(
      opts.q,
      top.map(({ row }) => {
        const local = row.shortText || row.focus || row.body;
        const ref = JSON.parse(row.refs ?? '[]')[0]?.text ?? '';
        return [local.slice(0, 235), ref.slice(0, 120)].join(' ').trim();
      }),
    );
    if (logits.length !== top.length || !logits.every(Number.isFinite))
      throw Error('Invalid reranker output');
    top.forEach(({ signals }, i) => {
      signals.score += 0.18 / (1 + Math.exp(-logits[i]!));
    });
    return { ...searchEvidence(db, opts, vector, root, ranks.sort(byScore)), reranked: top.length };
  }
  if (!initial.leads?.length) return initial;
  if (
    admitted &&
    !blocked &&
    (!searchDocument ||
      (first?.row.id === admitted.id &&
        (!second || first.signals.score - second.signals.score > closeAlternative)))
  )
    return initial;
  const pool = reviewPool(db, ranks, opts.itemKey || admitted ? 12 : 48);
  if (pool.length < 2) return initial;
  const { review, candidate } = await compareObjects(
    db,
    opts.q,
    pool,
    first!.signals.score,
    rerank,
  );
  const id = candidate.row.id;
  return { ...searchEvidence(db, opts, vector, root, ranks, review, id), reranked: pool.length };
}

async function compareObjects(
  db: DatabaseSync,
  q: string,
  pool: Ranked[],
  frontier: number,
  rerank: NonNullable<ReturnType<typeof evidenceReranker>>,
) {
  const logits = await rerank(
    q,
    pool.map(({ row }) => comparisonText(db, row)),
  );
  if (logits.length !== pool.length) throw Error('Invalid reranker output');
  // A text comparison cannot substitute a missing mathematical operation.
  // Keep the raw leader when its local evidence would be lost.
  const choice = pool[nomination(logits)]!;
  const primary = pool[0]!;
  const candidate = preserves(primary, choice) ? choice : primary;
  const review = new Map(pool.map(({ row }) => [row.id, 0]));
  let id = candidate.row.id;
  if (primary.row.kind === 'formula' && candidate.row.kind === 'formula') {
    // A comparator gives an order, not an extra similarity measurement.
    // Move within the original descending score slots. Skipped (warned)
    // candidates and all slots below the challenger stay untouched.
    const index = pool.indexOf(candidate);
    const prefix = pool.slice(0, index);
    if (
      primary.signals.score - candidate.signals.score <= 0.18 &&
      prefix.every((peer) => preserves(peer, candidate))
    ) {
      for (const [i, entry] of [candidate, ...prefix].entries())
        review.set(entry.row.id, pool[i]!.signals.score - entry.signals.score);
    } else id = primary.row.id;
  } else {
    review.set(id, Math.min(0.18, frontier - candidate.signals.score));
  }
  return { review, candidate: id === primary.row.id ? primary : candidate };
}

function meetsConditions(row: EvidenceRow, opts: SearchOptions) {
  return (
    verifyObject(JSON.parse(row.payload), opts, row.kind === 'text' ? row.body : undefined)
      .status !== 'insufficient'
  );
}

// A term can narrow a topic, but a neighbouring object's matching term
// cannot supply its identity. Compare both the complete retrieval signal
// and the object's own evidence before applying the condition.
function topicBinding(db: DatabaseSync, sorted: Ranked[], opts: SearchOptions) {
  const conflicts = new Set<string>();
  const first = sorted[0];
  if (!first) return conflicts;
  const otherPage = sorted.find(
    ({ row }) => row.attachment !== first.row.attachment || row.page !== first.row.page,
  );
  const a = first.signals;
  if (!accept(a, otherPage?.signals, opts) || present(db, first.row, isFixture(db)).citationWarning)
    return conflicts;
  // Decide each ID independently, including when the leader also has the
  // required term. A qualifying sibling never inherits the leader's topic.
  for (const { row, signals: b } of sorted) {
    const displaced = a.score - b.score > closeAlternative;
    const differentSubject =
      a.score > b.score &&
      a.objectSimilarity - b.objectSimilarity > closeAlternative &&
      a.selfCoverage >= b.selfCoverage &&
      row.kind === first.row.kind;
    if (displaced || differentSubject) conflicts.add(row.id);
  }
  return conflicts;
}

// Evaluate a description independently of the supplied ID, label or
// literal filter. Retain only an admitted subject whose own evidence
// distinguishes it from other eligible formulas on the same page.
// An abstention still leaves the original pointer available for inspection.
async function formulaConflicts(db: DatabaseSync, rows: Ranked[], opts: SearchOptions) {
  const conflicts = new Set(rows.map((x) => x.row.id));
  const fixture = isFixture(db);
  const eligible = rows.filter((x) => !present(db, x.row, fixture).citationWarning);
  const [lead, next] = eligible;
  if (!lead) return conflicts;
  // The original question chooses a page without access to the requested
  // label. The same comparison as discovery may resolve competing pages.
  let page = lead;
  const rerank = evidenceReranker();
  if (
    rerank &&
    opts.rerank !== false &&
    opts.mode === 'auto' &&
    opts.variant === 'hybrid' &&
    descriptiveQuery(opts.q) &&
    next &&
    lead.signals.score - next.signals.score <= closeAlternative
  ) {
    const pool = reviewPool(db, rows, opts.itemKey ? 12 : 48);
    if (pool.length > 1)
      page = (await compareObjects(db, opts.q, pool, lead.signals.score, rerank)).candidate;
  }
  const samePage = (x: Ranked) =>
    x.row.attachment === page.row.attachment && x.row.page === page.row.page;
  const local = eligible.filter(samePage);
  // Independent object evidence must also support the choice. In particular,
  // the comparator cannot override a sibling with a better local rank.
  if (local[0] !== page || page.signals.contradicted) return conflicts;
  const a = page.signals;
  const wanted = querySignals(opts.q).operations;
  if (wanted.some((op) => !a.operations.includes(op))) return conflicts;
  const unique =
    a.operations.length > 0 && eligible.every((x) => x === page || !preserves(page, x));
  if (!unique && !accept(a, eligible.find((x) => !samePage(x))?.signals, opts)) return conflicts;
  for (const other of local.slice(1)) {
    const b = other.signals;
    if (a.score <= b.score || !preserves(other, page)) return conflicts;
    if (
      preserves(page, other) &&
      a.selfCoverage <= b.selfCoverage &&
      a.objectSimilarity <= b.objectSimilarity
    )
      return conflicts;
  }
  conflicts.delete(page.row.id);
  return conflicts;
}

// An explicit ID is a location, not a waiver of the original question.
// Recompute on this read-only snapshot, once per paper and question per call.
export function citationConflicts(
  db: DatabaseSync,
  root: string,
  opts: SearchOptions,
  vector: number[] | undefined,
  bindFormula = false,
) {
  const scope = sourceScope(db, root, opts.variant, opts.itemKey);
  const rows = ranked(db, opts, vector, scope.allowed);
  return bindFormula && opts.kind === 'formula'
    ? formulaConflicts(db, rows, opts)
    : topicBinding(db, rows, opts);
}

export function searchEvidence(
  db: DatabaseSync,
  opts: SearchOptions,
  vector: number[] | undefined,
  root: string,
  prepared?: Ranked[],
  review?: Map<string, number>,
  nominee?: string,
) {
  const scope = sourceScope(db, root, opts.variant, opts.itemKey);
  const fixture = isFixture(db);
  const groups = new Map<string, Ranked[]>();
  for (const candidate of prepared ?? ranked(db, opts, vector, scope.allowed)) {
    const { row } = candidate;
    const current = scope.allowed.get(row.attachment);
    if (!current || current.sha !== row.sha || current.item !== row.item) continue;
    const page = row.attachment + '/' + row.page;
    const group = groups.get(page);
    if (group) group.push(candidate);
    else groups.set(page, [candidate]);
  }
  let pages = [...groups.values()];
  const address = locator(opts.q);
  const beforeChecks = pages.length;
  const exact =
    opts.itemKey && address?.only ? pages.flat().filter((x) => x.signals.exactLabel) : [];
  const direct = exact.length === 1;
  if (direct) {
    const found = exact[0]!;
    const others = groups.get(found.row.attachment + '/' + found.row.page)!;
    pages = [[found, ...others.filter((x) => x !== found)]];
  }
  const scoped = !!(opts.cell || opts.required?.length || opts.panel);
  const reviewedScore = (x: Ranked) => (review?.get(x.row.id) ?? 0) + x.signals.score;
  const byReview = (a: Ranked, b: Ranked) =>
    reviewedScore(b) - reviewedScore(a) ||
    Number(b.row.id === nominee) - Number(a.row.id === nominee) ||
    a.row.id.localeCompare(b.row.id);
  // Retain the pre-filter order to distinguish a close match from a
  // candidate that surfaces only because its competitors were removed.
  const thematic =
    !address &&
    !opts.pictures &&
    opts.mode === 'auto' &&
    opts.required?.length &&
    descriptiveQuery(opts.q);
  const topical = thematic ? pages.flat().sort(byReview) : [];
  const topicRank = new Map(topical.map(({ row }, i) => [row.id, i + 1]));
  const conflicts = opts.unresolved ?? topicBinding(db, topical, opts);
  if (scoped) {
    // All explicit constraints must be present on one object. Neither a matching
    // neighbour nor a reference in the same paper is sufficient.
    pages = pages
      .map((g) =>
        g.filter(
          ({ row, signals }) => (!direct || signals.exactLabel) && meetsConditions(row, opts),
        ),
      )
      .filter((g) => g.length)
      .sort((a, b) => b[0]!.signals.score - a[0]!.signals.score);
  }
  const first = pages[0]?.[0]?.signals;
  const accepted =
    first &&
    (opts.pictures
      ? opts.policy === 'explore' || first.score >= (opts.policy === 'strict' ? 0.15 : 0.1)
      : direct || accept(first, pages[1]?.[0]?.signals, opts));
  const hits = (accepted ? pages : []).slice(0, opts.limit).flatMap((group) => {
    const { row, signals } = group[0]!;
    if (opts.policy !== 'explore' && signals.contradicted) return [];
    if (
      opts.pictures &&
      opts.policy !== 'explore' &&
      signals.score < (opts.policy === 'strict' ? 0.15 : 0.1)
    )
      return [];
    const object = present(db, row, fixture, !!address);
    if (opts.policy === 'strict' && object.citationWarning) return [];
    if (conflicts.has(row.id)) return [];
    const others = group
      .slice(1)
      .filter((x) => x.row.kind === row.kind && row.kind !== 'text' && !conflicts.has(x.row.id));
    return [
      {
        ...object,
        score: signals.score,
        ...(signals.magnitudeOnly
          ? { numericWarning: 'Magnitude match only. Check the original sign before citing.' }
          : {}),
        route: opts.pictures ? 'appearance' : direct ? 'unique_label' : opts.mode,
        ...(scoped
          ? {
              verification: verifyObject(
                JSON.parse(row.payload),
                opts,
                row.kind === 'text' ? row.body : undefined,
              ),
            }
          : {}),
        similarity: signals.similarity,
        references: JSON.parse(row.refs ?? '[]').slice(0, 1),
        samePage: others.slice(0, 3).map((x) => peer(x.row)),
        moreOnPage: others.length > 3,
      },
    ];
  });
  // A second read is opt-in. It never changes the primary rank or expands scope.
  const firstHit = hits[0];
  let alternative;
  if (
    opts.reviewAlternative &&
    firstHit &&
    !address &&
    !scoped &&
    !opts.pictures &&
    opts.variant === 'hybrid' &&
    opts.mode === 'auto' &&
    opts.policy !== 'explore'
  ) {
    const nearby = pages
      .flat()
      .filter(
        ({ row, signals }) =>
          row.id !== firstHit.id &&
          row.kind === firstHit.kind &&
          !signals.contradicted &&
          row.attachment === firstHit.attachmentKey &&
          firstHit.score - signals.score <= (firstHit.citationWarning ? 0.19 : closeAlternative) &&
          signals.similarity >= 0.43,
      )
      .sort((a, b) => b.signals.score - a.signals.score);
    for (const { row, signals } of nearby) {
      const hit = present(db, row, fixture);
      if (hit.citationWarning) continue;
      if (opts.policy === 'strict' && !accept(signals, undefined, opts)) continue;
      if (hit.page === firstHit.page && hit.label === firstHit.label) continue;
      alternative = {
        ...hit,
        score: signals.score,
        reason: firstHit.citationWarning ? 'attribution_warning' : 'close_score',
      };
      break;
    }
  }
  // Derive leads from the same ranking before page collapse. Hard filters have
  // already run. A weak lead never changes the legacy admission decision.
  const pointers = opts.pointers
    ? pages
        .flat()
        .filter(({ signals }) => !address || signals.exactLabel)
        .sort(byReview)
    : [];
  const proposal = pointers[0];
  // A conflicting comparison on the admitted object's page cannot justify
  // either automatic extraction or a wider score gap to its alternatives.
  // Keep the original scores together with their order in that case.
  const disputed =
    review &&
    proposal &&
    firstHit &&
    proposal.row.id === firstHit.id &&
    pointers.some(
      (p) =>
        p.row.id !== firstHit.id &&
        p.row.page === firstHit.page &&
        p.row.attachment === firstHit.attachmentKey &&
        p.row.kind === firstHit.kind &&
        reviewedScore(proposal) - reviewedScore(p) <= closeAlternative &&
        (review.get(p.row.id) ?? 0) > (review.get(proposal.row.id) ?? 0),
    );
  if (disputed) pointers.sort(byScore);
  const leader = pointers[0];
  const contested = firstHit && leader && (leader.row.id !== firstHit.id || disputed);
  const leadScore = (x: Ranked) => (disputed ? x.signals.score : reviewedScore(x));
  const leads = pointers.slice(0, opts.limit).map(({ row, signals }) => {
    const displaced = conflicts.has(row.id);
    const obj = present(db, row, fixture, !!address);
    const caption = String(obj.caption || JSON.parse(row.payload).latex || obj.snippet);
    return {
      id: row.id,
      itemKey: row.item,
      attachmentKey: row.attachment,
      kind: row.kind,
      label: row.label,
      page: row.page,
      ...coordinates(obj),
      ...(obj.numbering ? { numbering: obj.numbering } : {}),
      caption: caption.slice(0, 130),
      ...(caption.length > 130 ? { truncated: true } : {}),
      ...(signals.operations.length ? { matchingOperations: signals.operations } : {}),
      basis: signals.exactLabel
        ? 'label'
        : opts.pictures
          ? 'appearance'
          : signals.selfCoverage
            ? 'object_terms'
            : opts.mode === 'keyword'
              ? 'context'
              : 'similarity',
      score: Math.round(leadScore({ row, signals }) * 10000) / 10000,
      ...(review?.has(row.id) ? { reranked: true } : {}),
      ...(row.id === nominee ? { nominated: true } : {}),
      ...(row.id === nominee || review?.get(row.id)
        ? { initialScore: Math.round(signals.score * 10000) / 10000 }
        : {}),
      ...(topicRank.has(row.id) ? { topicRank: topicRank.get(row.id) } : {}),
      ...(displaced ? { warning: 'topic_conflict' } : {}),
      ...(obj.citationWarning ? { warning: obj.citationWarning.reason } : {}),
      ...(signals.magnitudeOnly ? { magnitudeOnly: true } : {}),
      ...(!hits.length ||
      displaced ||
      signals.contradicted ||
      opts.policy === 'explore' ||
      obj.citationWarning
        ? { lowConfidence: true }
        : {}),
    };
  });
  function gapReason() {
    if (!scope.indexed) return 'not_indexed';
    if (!scope.allowed.size) return 'source_unverified';
    if (!beforeChecks) {
      const parsed = db
        .prepare(
          'SELECT 1 FROM evidence WHERE variant=? AND (? IS NULL OR kind=?) AND (? IS NULL OR item=?) LIMIT 1',
        )
        .get(
          opts.variant,
          opts.kind ?? null,
          opts.kind ?? null,
          opts.itemKey ?? null,
          opts.itemKey ?? null,
        );
      return parsed ? 'no_recall' : 'no_parsed_objects';
    }
    if (scoped && !pages.length) return 'conditions_not_met';
    if (address && !pointers.length) return 'address_not_found';
    if (leader && conflicts.has(leader.row.id)) return 'topic_conflict';
    if (!hits.length) return 'low_confidence';
    if (contested) return 'competing_objects';
    return undefined;
  }
  return {
    hits,
    ...(opts.pointers
      ? { leads, remaining: pointers.length - leads.length, gap: gapReason() }
      : {}),
    ...(alternative ? { alternative } : {}),
    attachments: scope.allowed.size,
    indexed: scope.indexed,
    excluded: scope.excluded,
    fixture,
    ...(scoped ? { conditionsApplied: true } : {}),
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
    ...present(db, row, isFixture(db)),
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
