import { tokenize } from './tokenize.js';
import type { Kind, SearchOptions } from './evidence.js';

type Match = {
  kind: Kind;
  label: string | null;
  body: string;
  payload: string;
  focus: string | null;
  bodyCos: number;
  focusCos: number;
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
  const t = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[α-ω∆ϕ]/gu, (c) => ' ' + (symbols.get(c) ?? (c === '∆' ? 'delta' : 'phi')) + ' ')
    .replace(/(?<=\d)\s+(?=\.)|(?<=\.)\s+(?=\d)/g, '');
  return new Set((t.match(/[a-z]+[a-z0-9]*|\d+(?:\.\d+)?/g) ?? []).filter((w) => !skip.has(w)));
}

export function querySignals(q: string) {
  const terms = words(q);
  const label = q
    .match(
      /(?:\b(?:fig(?:ure)?|tab(?:le)?|eq(?:uation)?)\.?|图|表|公式)\s*\(?\s*([a-z]?\d{1,3}(?:\.\d+)?[a-z]?|[ivxlcdm]{1,7})(?![a-z0-9])/i,
    )?.[1]
    ?.toLowerCase();
  const required = [...q.matchAll(/["“]([^"”]{2,100})["”]/g)].map((x) => x[1]!.toLowerCase());
  const numbers = [...terms].filter((t) => /^\d{3,}$|^\d+\.\d+$/.test(t));
  const phrases = [...new Set(tokenize(q))].slice(0, 48);
  const weight = (s: string) => (s.includes('.') ? 3 : s.length === 1 ? 0.65 : 2);
  const total = [...terms].reduce((s, t) => s + weight(t), 0);
  function cover(tokens: Set<string>) {
    let found = 0;
    for (const word of terms) if (tokens.has(word)) found += weight(word);
    return total ? found / total : 0;
  }
  return { terms, label, required, numbers, phrases, cover };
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
  const self = words(raw);
  const context = words(row.body + ' ' + (row.focus ?? ''));
  const selfCoverage = query.cover(self);
  const coverage = query.cover(context);
  const exactLabel = query.label !== undefined && query.label === row.label;
  const contradicted =
    (!!query.label && !exactLabel) ||
    query.required.some(
      (s) => !(raw + ' ' + row.body + ' ' + (row.focus ?? '')).toLowerCase().includes(s),
    ) ||
    query.numbers.some((n) => !self.has(n) && !context.has(n));
  const similarity = Math.max(row.bodyCos, row.focusCos);
  const semantic =
    mode === 'keyword' ? 0 : 0.65 * similarity + (0.35 * (row.bodyCos + row.focusCos)) / 2;
  const wordBonus =
    mode === 'semantic'
      ? 0
      : (row.kind === 'formula' ? 0.17 : 0.12) * selfCoverage +
        0.065 * coverage +
        (row.lexicalRank ? 0.032 / (1 + row.lexicalRank / 5) : 0);
  const score = semantic + wordBonus + (exactLabel ? 0.1 : 0) - (contradicted ? 0.13 : 0);
  return { score, similarity, coverage, selfCoverage, contradicted, exactLabel };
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
