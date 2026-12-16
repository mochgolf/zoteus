import { createHash } from 'node:crypto';

/** Numeric equivalence is a retrieval hint. Unit, sign and location stay explicit for verification. */
const digits = '零一二三四五六七八九';
export function canonicalLabel(label: string) {
  const s = label.normalize('NFKC').trim().toLowerCase();
  if (/^[零一二三四五六七八九十]{1,3}$/.test(s)) {
    if (s.length === 1 && s !== '十') return String(digits.indexOf(s));
    const m = s.match(/^(.?)十(.?)$/);
    if (m && !m[1]?.includes('十') && !m[2]?.includes('十'))
      return String(10 * (m[1] ? digits.indexOf(m[1]) : 1) + (m[2] ? digits.indexOf(m[2]) : 0));
  }
  if (/^(?=.)m{0,3}(cm|cd|d?c{0,3})(xc|xl|l?x{0,3})(ix|iv|v?i{0,3})$/.test(s)) {
    const roman: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100, d: 500, m: 1000 };
    return String(
      [...s].reduce((v, c, i) => v + roman[c]! * (roman[c]! < (roman[s[i + 1]!] ?? 0) ? -1 : 1), 0),
    );
  }
  return s;
}

// A panel token has its own namespace. Its letter can also be a Roman
// numeral. Only a parent designator may supply the object label.
const address =
  /(?:\b(fig(?:ure)?|tab(?:le)?|eq(?:uation)?)\.?|((?<!子)图|表|公式))\s*\(?\s*([a-z]?\d{1,3}(?:\.\d+)?[a-z]?|[ivxlcdm]{1,7}|[零一二三四五六七八九十]{1,3})(?![a-z0-9])\s*\)?/gi;

export function locations(q: string) {
  const text = q.normalize('NFKC').trim();
  return Array.from(text.matchAll(address), (m) => {
    const tag = m[1] ?? m[2]!;
    const kind = /^(fig|图)/i.test(tag) ? 'figure' : /^(tab|表)/i.test(tag) ? 'table' : 'formula';
    return {
      kind,
      label: canonicalLabel(m[3]!),
      only: !text
        .replace(m[0], '')
        .trim()
        .replace(/[.。?？]$/, ''),
    } as const;
  });
}

export function locator(q: string) {
  return locations(q)[0];
}

export function withoutLocations(q: string) {
  return q
    .normalize('NFKC')
    .replace(address, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.,:，。；;：-]+|[\s.,:，。；;：-]+$/g, '');
}

const scales: Record<string, [string, number]> = {
  ms: ['s', 1e-3],
  s: ['s', 1],
  μs: ['s', 1e-6],
  us: ['s', 1e-6],
  mm: ['m', 1e-3],
  cm: ['m', 0.01],
  m: ['m', 1],
  km: ['m', 1e3],
  hz: ['hz', 1],
  khz: ['hz', 1e3],
  '%': ['%', 1],
};
function clean(s: string) {
  return s
    .replace(/([0-9.])\s*[×·]\s*10\s*\^?\s*\{?([⁻⁺⁰¹²³⁴⁵⁶⁷⁸⁹]+|[−+-]?\d+)\}?/g, '$1e$2')
    .normalize('NFKC')
    .replace(/[−﹣]/g, '-')
    .replace(/(?<=\d),(?=\d{3}(?:,|\D|$))/g, '')
    .replace(/(?<=\d)\s+(?=\.)|(?<=\.)\s+(?=\d)/g, '');
}
const literal =
  /(?<![\w.])([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)(?:\s*(%|(?:ms|μs|us|s|mm|cm|km|m|khz|hz)(?![\w/⁻^]))|)/giu;
export function measures(t: string) {
  return Array.from(clean(t).matchAll(literal), (m) => {
    const [unit, factor] = scales[m[2]?.toLowerCase() ?? ''] ?? ['', 1];
    const v = Number(m[1]) * factor;
    return { unit, value: Number.isFinite(v) ? Number(v.toPrecision(14)) : NaN, raw: m[0] };
  });
}

export function numericText(s: string) {
  return clean(s).replace(literal, (full, a, b) => {
    const scale = scales[b?.toLowerCase() ?? ''];
    const n = Number(a) * (scale?.[1] ?? 1);
    return Number.isFinite(n)
      ? (a.startsWith('+') ? '+' : '') +
          String(Number(n.toPrecision(14))) +
          (scale ? ' ' + scale[0] : '')
      : full;
  });
}

export type CellCheck = { row: string[]; column: string[]; value: string };
export type EvidenceCheck = { required?: string[]; cell?: CellCheck; panel?: string };
const flatten = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
export function containsTerm(text: string, term: string) {
  const t = flatten(term);
  const escaped = t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    (/^[a-z0-9]/.test(t) ? '(?<![a-z0-9])' : '') +
      escaped +
      (/[a-z0-9]$/.test(t) ? '(?![a-z0-9])' : ''),
    'u',
  ).test(flatten(text));
}
type Detail = {
  kind?: string;
  parts?: { name: string; text?: string; box?: number[] }[];
  panelText?: string[];
  caption?: string;
  grid?: string[][];
  latex?: string;
  raw?: string;
};

type PanelCaption = { name?: string; text: string; box?: number[] };
// Never infer a label from position. Older indexes may contain only text, or
// several labelled clauses within one string. Such text supplies no crop.
export function panelCaptions(d: Detail) {
  const result: PanelCaption[] = [];
  for (const part of d.parts ?? []) {
    if (part.text?.trim()) result.push({ name: part.name, text: part.text, box: part.box });
  }
  for (const block of d.panelText ?? []) {
    if (result.some((p) => p.text === block)) continue;
    for (const text of block
      .split(/(?=(?:^|\s)\([a-z]\)\s)/i)
      .map((t) => t.trim())
      .filter(Boolean)) {
      if (!result.some((p) => p.text.trim() === text))
        result.push({ name: /^\(([a-z])\)\s/i.exec(text)?.[1]?.toLowerCase(), text });
    }
  }
  return result;
}

type Location = {
  field: 'caption' | 'panelCaptions' | 'content' | 'table';
  index?: number;
  start?: number;
  end?: number;
  row?: number;
  column?: number;
};
export function verifyObject(d: Detail, checks: EvidenceCheck, nativeText?: string) {
  const cells = d.grid ?? [];
  const cell = checks.cell ? checkCell(cells, checks.cell) : undefined;
  const terms = checks.required ?? [];
  if (!terms.length && !cell && !checks.panel) return { status: 'unverified', required: [], cell };
  const panels = panelCaptions(d);
  type Passage = { text: string; location: Location };
  const common: Passage[] = [];
  const alternatives: (Passage & { name?: string })[] = panels.map((p, i) => ({
    name: p.name,
    text: p.text,
    location: { field: 'panelCaptions', index: i + 1 },
  }));
  // A caption can itself contain labelled clauses. Only the introduction
  // is shared. Keep source offsets so truncation cannot expose a sibling match.
  const caption = d.caption ?? '';
  const figure = d.kind === 'figure' || panels.length > 0 || !!d.parts?.length;
  const markers = figure ? [...caption.matchAll(/(?<!\w)\(([a-z])\)(?=\s|:)/gi)] : [];
  if (caption)
    common.push({ text: caption.slice(0, markers[0]?.index), location: { field: 'caption' } });
  for (const [i, m] of markers.entries()) {
    const start = m.index,
      end = markers[i + 1]?.index ?? caption.length;
    alternatives.push({
      name: m[1]!.toLowerCase(),
      text: caption.slice(start, end),
      location: { field: 'caption', start, end },
    });
  }
  if (!figure && !cells.length) {
    for (const text of [d.latex, d.raw, nativeText])
      if (text) common.push({ text, location: { field: 'content' } });
  }
  for (const [i, row] of cells.entries())
    for (const [j, text] of row.entries()) {
      if (cell && !cell.path?.some(([r, c]) => r === i + 1 && c === j + 1)) continue;
      common.push({ text, location: { field: 'table', row: i + 1, column: j + 1 } });
    }
  const requested = checks.panel;
  const validPanel =
    !requested ||
    (panels.filter((p) => p.name === requested).length <= 1 &&
      markers.filter((m) => m[1]!.toLowerCase() === requested).length <= 1 &&
      (d.parts?.filter((p) => p.name === requested).length ?? 0) === 1);
  const shared = terms.map((term) => common.find((v) => containsTerm(v.text, term))?.location);
  // Only one panel can supplement the common caption for one request.
  const matched = alternatives.find(
    (p) =>
      (!requested || p.name === requested) &&
      terms.every((term, i) => shared[i] || containsTerm(p.text, term)),
  );
  const required = terms.map((term, i) => {
    const location = shared[i] ?? matched?.location;
    return { term, found: !!location, location };
  });
  const status =
    !validPanel || required.some((r) => !r.found) || (cell && cell.status !== 'matched')
      ? 'insufficient'
      : terms.length || cell
        ? 'constraints_matched'
        : 'unverified';
  return { status, required, cell, ...(checks.panel ? { panel: checks.panel } : {}) };
}
export type Verification = ReturnType<typeof verifyObject>;

function checkCell(
  grid: string[][],
  c: CellCheck,
): {
  status: string;
  row?: number;
  column?: number;
  path?: number[][];
  text?: string;
  headers?: string[];
  requestSha256?: string;
} {
  const wanted = measures(c.value);
  if (
    wanted.length !== 1 ||
    !Number.isFinite(wanted[0]!.value) ||
    clean(c.value).trim() !== wanted[0]!.raw
  )
    return { status: 'invalid_value' };
  const matches: {
    row: number;
    column: number;
    text: string;
    headers: string[];
    path: number[][];
  }[] = [];
  for (const [i, row] of grid.entries()) {
    for (const [j, text] of row.entries()) {
      if (!c.row.every((s) => row.slice(0, j).some((v) => flatten(v) === flatten(s)))) continue;
      const heads = grid.slice(0, i).map((r) => r[j] ?? '');
      // Only use a contiguous header prefix. Do not treat preceding data cells as headers.
      const firstData = heads.findIndex((v) => /^\s*[+−-]?\d/.test(v));
      const headers = heads.slice(0, firstData < 0 ? i : firstData);
      if (c.column.every((s) => headers.some((v) => flatten(v) === flatten(s))))
        matches.push({
          row: i + 1,
          column: j + 1,
          text,
          headers,
          path: [
            [i + 1, j + 1],
            ...c.row.map((s) => [
              i + 1,
              1 + row.slice(0, j).findIndex((v) => flatten(v) === flatten(s)),
            ]),
            ...headers.flatMap((v, r) => (v.trim() ? [[r + 1, j + 1]] : [])),
          ],
        });
    }
  }
  if (matches.length !== 1) return { status: matches.length ? 'ambiguous' : 'not_located' };
  const m = matches[0]!;
  const unit = m.headers
    .map((h) => h.match(/\(\s*(s|ms|μs|us|m|km|mm|cm|Hz|kHz|%)\s*\)/i)?.[1])
    .find(Boolean);
  const value = clean(m.text).trim();
  const actual = measures(value);
  if (actual.length !== 1 || actual[0]!.raw !== value) return { ...m, status: 'ambiguous' };
  const parsed = measures(value + (unit && !actual[0]!.unit ? ' ' + unit : ''))[0]!;
  return {
    ...m,
    // Bind the exact requested axes and value without echoing an answer
    // that may be absent from the projected table.
    requestSha256: createHash('sha256')
      .update(JSON.stringify([c.row, c.column, c.value]))
      .digest('hex'),
    status:
      parsed.unit === wanted[0]!.unit && parsed.value === wanted[0]!.value
        ? 'matched'
        : 'not_matched',
  };
}

/** The neighborhood can include adjacent figures. The marker warns of
 * ambiguous attribution, without trying to relabel a crop from nearby text. */
export function conflictingCaptions(body: string, label: string | null) {
  if (!label) return;
  const captions = [
    ...body.normalize('NFKC').matchAll(/\bfig(?:ure)?\.?\s*(\d{1,3}[a-z]?)\s*[.:](?=\s)/gi),
  ];
  const labels = [...new Set(captions.map((m) => canonicalLabel(m[1]!)))];
  if (labels.length < 2 || !labels.includes(canonicalLabel(label))) return;
  return {
    reason: 'multiple_figure_captions' as const,
    labels,
    instruction:
      'Do not cite this ID until the crop and caption have been checked on the full PDF page.',
  };
}
