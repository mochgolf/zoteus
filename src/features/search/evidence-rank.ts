import { canonicalLabel, locator, numericText } from './scientific.js';
import { equationRequest, equationSupport } from './equation.js';
import { tokenize } from './tokenize.js';
import type { Kind, SearchOptions } from './evidence.js';

type Match = {
  kind: Kind;
  label: string | null;
  body: string;
  payload: string;
  focus: string | null;
  refs?: string | null;
  bodyCos: number;
  focusCos: number;
  anchorCos?: number;
  siblings?: { expression?: string }[];
  lexicalRank: number;
};

const skip = new Set(
  'an and are as at be by can diagram do does figure find for from how in is it of on or plot show shows table that the this to what when where which with formula equation fig eq'.split(
    ' ',
  ),
);
const greek =
  'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega'.split(
    ' ',
  );
const symbols = new Map(Array.from('αβγδεζηθικλμνξοπρστυφχψω').map((c, i) => [c, greek[i]!]));

function words(text: string) {
  const t = numericText(text)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[α-ω∆ϕ]/gu, (c) => ' ' + (symbols.get(c) ?? (c === '∆' ? 'delta' : 'phi')) + ' ')
    .replace(/(?<=\d)\s+(?=\.)|(?<=\.)\s+(?=\d)/g, '');
  return new Set(
    (t.match(/[a-z]+[a-z0-9]*|[+-]?\d+(?:\.\d+)?/g) ?? []).filter((w) => !skip.has(w)),
  );
}

// Cache only source text after sourceScope has checked the attachment. Never cache
// queries, authorizations, or results. Content keys avoid versioning by path.
const wordSets = new Map<string, Set<string>>();
function sourceWords(text: string) {
  if (text.length > 6000) return words(text);
  const cached = wordSets.get(text);
  if (cached) return cached;
  if (wordSets.size >= 2048) wordSets.delete(wordSets.keys().next().value!);
  const value = words(text);
  wordSets.set(text, value);
  return value;
}

function includes(tokens: Set<string>, term: string) {
  if (tokens.has(term)) return true;
  if (term.startsWith('+')) return tokens.has(term.slice(1));
  return /^\d/.test(term) && (tokens.has('-' + term) || tokens.has('+' + term));
}

export function querySignals(q: string) {
  const terms = words(q);
  const where = locator(q);
  const label = where?.label;
  const required = [...q.matchAll(/["“]([^"”]{2,100})["”]/g)].map((x) => x[1]!.toLowerCase());
  const numbers = [...terms].filter((t) => /^[+-]?\d{3,}$|^[+-]?\d+\.\d+$/.test(t));
  const phrases = [...new Set(tokenize(q))].slice(0, 48);
  const weight = (s: string) => (s.includes('.') ? 3 : s.length === 1 ? 0.65 : 2);
  const total = [...terms].reduce((s, t) => s + weight(t), 0);
  function cover(tokens: Set<string>) {
    let found = 0;
    for (const word of terms) if (includes(tokens, word)) found += weight(word);
    return total ? found / total : 0;
  }
  return { terms, where, label, required, numbers, phrases, cover, operations: equationRequest(q) };
}

export function rankObject(
  row: Match,
  query: ReturnType<typeof querySignals>,
  mode: SearchOptions['mode'],
) {
  const obj = JSON.parse(row.payload);
  const raw = [
    obj.raw,
    obj.caption,
    obj.latex?.replace(/(?<=\d)\s+(?=[\d.])|(?<=\.)\s+(?=\d)/g, ''),
    obj.grid?.flat().join(' '),
  ].join(' ');
  const self = sourceWords(raw);
  const context = sourceWords(row.body + ' ' + (row.focus ?? ''));
  const selfCoverage = query.cover(self);
  // A long grid can crowd explicit mentions out of the embedding passage.
  // Restore those words for topical scoring only, never for literal checks.
  const useAnchor =
    row.anchorCos !== undefined && !query.label && !query.numbers.length && !query.required.length;
  const mentions =
    useAnchor && mode === 'auto' && row.kind === 'table' && row.refs
      ? (JSON.parse(row.refs) as { rule: string; text: string }[])
          .filter((ref) => ref.rule === 'explicit')
          .map((ref) => ref.text)
          .join(' ')
      : '';
  const coverage = query.cover(
    mentions ? sourceWords([row.body, row.focus, mentions].join(' ')) : context,
  );
  const exactLabel =
    query.label !== undefined &&
    row.label !== null &&
    query.label === canonicalLabel(row.label) &&
    query.where?.kind === row.kind;
  const contradicted =
    (!!query.label && !exactLabel) ||
    query.required.some(
      (s) => !(raw + ' ' + row.body + ' ' + (row.focus ?? '')).toLowerCase().includes(s),
    ) ||
    query.numbers.some((n) => !includes(self, n) && !includes(context, n));
  // A query for a magnitude can retrieve a decrease. Never infer equality
  // from that match. Explicit signs and cell checks remain strict.
  const magnitudeOnly = query.numbers.some(
    (n) =>
      /^\d/.test(n) &&
      !self.has(n) &&
      !self.has('+' + n) &&
      (self.has('-' + n) || (!includes(self, n) && !context.has(n) && context.has('-' + n))),
  );
  // The compact caption or equation introduction is less exposed to neighboring objects.
  // Keep literal and addressed lookups on their established scoring path.
  const base = Math.max(row.bodyCos, row.focusCos);
  const similarity = useAnchor ? Math.max(base, row.anchorCos!) : base;
  const semantic = mode === 'keyword' ? 0 : 0.65 * base + (0.35 * (row.bodyCos + row.focusCos)) / 2;
  const share = row.kind === 'formula' ? 0.28 : row.kind === 'figure' ? 0.18 : 0.48;
  const blended =
    useAnchor && mode !== 'keyword' ? (1 - share) * semantic + share * row.anchorCos! : semantic;
  // A symbolic request can be compared to a mathematical expression even
  // when none of the surrounding natural-language words are identifiers.
  const requested =
    row.kind === 'formula' && mode === 'auto' && !query.where ? query.operations : [];
  const operations = requested.length
    ? equationSupport(requested, obj.latex || obj.raw || '', row.siblings)
    : [];
  const local = requested.length ? operations.length / requested.length : selfCoverage;
  const wordBonus =
    mode === 'semantic'
      ? 0
      : (row.kind === 'formula' ? 0.17 : 0.12) * local +
        0.065 * coverage +
        (row.lexicalRank ? 0.032 / (1 + row.lexicalRank / 5) : 0);
  const score =
    blended +
    wordBonus -
    (obj.geometry?.state === 'panel' ? 0.14 : 0) +
    (exactLabel ? 0.1 : 0) -
    (contradicted ? 0.13 : 0);
  return {
    score,
    similarity,
    coverage,
    selfCoverage,
    contradicted,
    exactLabel,
    magnitudeOnly,
    objectSimilarity: row.anchorCos ?? row.focusCos,
    operations,
  };
}

export type Signals = ReturnType<typeof rankObject>;

// Heuristic abstention for this CPU embedding profile. Rank alone cannot
// distinguish an irrelevant nearest neighbour from a supported answer.
export function accept(best: Signals, runner: Signals | undefined, opts: SearchOptions) {
  if (opts.policy === 'explore') return true;
  if (best.contradicted) return false;
  const strict = opts.policy === 'strict';
  const gap = best.score - (runner?.score ?? 0);
  const literal = Math.max(best.selfCoverage, best.coverage);
  if (opts.mode === 'keyword') return literal >= (strict ? 0.85 : 0.55);
  if (best.selfCoverage >= 0.8 && best.similarity >= 0.4 && (!strict || gap >= 0.018)) return true;
  if (strict)
    return (
      best.similarity >= 0.56 &&
      (gap >= 0.02 || best.similarity >= 0.66) &&
      (literal === 0 || literal >= 0.45)
    );
  // Literal numeric matches and separated symbolic matches can have low cosine.
  return (
    best.similarity >= 0.54 ||
    (best.similarity >= 0.52 && /\p{Script=Han}/u.test(opts.q)) ||
    (best.similarity >= 0.47 && literal >= 0.45) ||
    (best.similarity >= 0.35 && literal >= 0.65 && gap >= 0.035) ||
    (best.similarity >= 0.45 && gap >= 0.05 && /[_^]/.test(opts.q))
  );
}
