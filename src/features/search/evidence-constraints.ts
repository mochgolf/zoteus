/** A small, deterministic grammar for literal object requirements, not a claim verifier. */
const marker =
  /\b(?:must|shall)\s+(?:explicitly\s+)?(?:contain|include|mention|say|show|list)\s+(?:(?:the\s+)?(?:literal|term|phrase|words?)\s+)?|\bincluding\s+|(?:必须|须|务必|要求)(?:在)?(?:同一(?:对象|证据|张图|张表|个图表)(?:中|内)?)?(?:同时|明确|原文|直接|还要)*(?:含有|包含|包括|写明|出现|标明|提到|列出|给出|标注)(?:英文|术语|字样|词语|短语|词)*\s*[:：]?\s*/giu;
const quote = /["“「『‘`]([^"”」』’`\n]{1,128})["”」』’`]/gu;
const trim = (s: string) =>
  s
    .trim()
    .replace(/[，,;；。？！!?\s]+$/u, '')
    .trim();

export function literalRequest(input: string, required?: string[]) {
  const text = input.normalize('NFKC');
  const found: string[] = [];
  let first = -1;
  for (const m of text.matchAll(marker)) {
    const before = text.slice(0, m.index);
    if (/(?:不|无|无需|不作|不做|不必|not\s*)$/iu.test(before)) continue;
    const rest = text.slice(m.index! + m[0].length);
    const part = rest
      .split(/[;；,，。!?！？\n]/u, 1)[0]!
      .trim()
      .replace(/\.$/, '');
    if (!part || /^(?:not\b|no\b|不|无)/iu.test(part)) continue;
    const quoted = [...part.matchAll(quote)];
    const loose = /^including/i.test(m[0]);
    // "including" in the middle of ordinary prose can introduce examples.
    if (loose && rest.trim() !== part && !/^[.。!?？]$/.test(rest.trim().slice(part.length)))
      continue;
    if (loose && /\b(?:for example|such as|but not limited|or|etc)\b/i.test(part)) continue;
    if (loose && !quoted.length && /^(?:the|an?)\s.+\sand\s/i.test(part)) continue;
    const terms = part
      .split(/\s+(?:and|as well as)\s+|[、]|(?<=["”」』’`])\s*(?:和|及|与|以及)\s*(?=["“「『‘`])/iu)
      .map((s) => s.trim())
      .filter(Boolean);
    const values =
      quoted.length &&
      /^["“「『‘`]/.test(part) &&
      !trim(part.replace(quote, '').replace(/\band\b|\bas well as\b|以及|和|与|及|、/giu, ''))
        ? quoted.map((q) => q[1]!.trim())
        : terms;
    if (
      !values.length ||
      values.some(
        (t) =>
          !t ||
          t.length > 128 ||
          t.split(/\s+/).length > 7 ||
          /["“”「」『』`]/.test(t) ||
          /\bor\b|或者/iu.test(t),
      )
    )
      continue;
    if (first === -1) first = m.index!;
    found.push(...values);
  }
  const unique = (terms: string[]) => [
    ...new Map(terms.map((term) => [term.normalize('NFKC').toLowerCase(), term])).values(),
  ];
  const inferred = unique(found);
  const combined = unique([...(required ?? []), ...inferred]);
  if (combined.length > 12)
    throw Error('At most twelve distinct evidence conditions are supported.');
  // A scope clause immediately before the marker is part of the constraint.
  const topic =
    first >= 0
      ? trim(
          text
            .slice(0, first)
            .replace(/[,;]\s*(?:在)?同一(?:对象|证据|张图|张表|个图表)(?:中|内)?\s*$/u, ''),
        )
      : '';
  return { q: topic || input, required: combined.length ? combined : undefined, inferred };
}

export function panelRegion(
  box: number[],
  parts: { name: string; box: number[] }[] | undefined,
  name: string,
) {
  const matches = parts?.filter((p) => p.name === name) ?? [];
  if (matches.length !== 1 || !Array.isArray(box) || box.length !== 4) return;
  const piece = matches[0]!.box;
  if (!Array.isArray(piece) || piece.length !== 4 || !piece.every(Number.isFinite)) return;
  const v = piece.map((x, i) => {
    const j = i % 2;
    return (x - box[j]!) / (box[j + 2]! - box[j]!);
  });
  if (v.some((x) => !Number.isFinite(x) || x < 0 || x > 1) || v[2]! <= v[0]! || v[3]! <= v[1]!)
    return;
  return v as [number, number, number, number];
}

// Positional descriptions and bare letters cannot identify a panel.
export function namedPanel(input: string) {
  const names = [
    ...input
      .normalize('NFKC')
      .matchAll(/(?:\bpanel\s+|子图\s*|面板\s*)\(?([a-z])\)?(?![a-z0-9])/gi),
  ].map((m) => m[1]!.toLowerCase());
  return new Set(names).size === 1 ? names[0] : undefined;
}

// Apply before lexical retrieval, embedding, local comparison and binding.
// Only discard a leading request verb, never a mathematical qualifier.
export function subjectQuery(q: string, kind?: string) {
  if (kind !== 'formula') return q;
  return (
    q
      .trim()
      .replace(
        /^(?:(?:(?:can|could|would) you\s+)?(?:please[,\s]+)?(?:find|locate|retrieve|show(?: me)?|look up|search for|identify)\s+|请(?:你|帮我|帮忙)?(?:查找|找出|寻找|检索|定位|给出|展示|查阅)\s*)/i,
        '',
      ) || q
  );
}
