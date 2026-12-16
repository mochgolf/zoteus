import { canonicalLabel, conflictingCaptions, locator, locations } from './scientific.js';

type Geometry = {
  state: string;
  duplicateLabel?: boolean;
  source?: string;
  numbering?: { section: 'main' | 'appendix'; appendixPage: number };
  sharedCaption?: boolean;
  sharedDisplay?: boolean;
  captionBox?: number[];
  side?: string;
};
// A numbering restart resolves a physical caption, never a bare address.
// Old indexes and captions with incomplete geometry retain the duplicate warning.
function pageNumbering(g: Geometry | undefined, page: number) {
  const proof = g?.numbering;
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    !g?.duplicateLabel ||
    !proof ||
    g.state !== 'aligned' ||
    g.source !== 'caption' ||
    g.sharedCaption ||
    !Number.isSafeInteger(proof.appendixPage) ||
    proof.appendixPage <= 1 ||
    proof.section !== (page < proof.appendixPage ? 'main' : 'appendix')
  )
    return;
  const b = g.captionBox;
  if (b?.length === 4 && b.every(Number.isFinite) && b[0]! < b[2]! && b[1]! < b[3]!) return proof;
}

// Eligibility is about attribution. Even eligible images can contain OCR and model errors.
export function attribution(
  kind: string,
  label: string | null,
  body: string,
  geometry?: Geometry,
  location?: { page: number; addressed: boolean },
) {
  const numbering =
    location && label && (kind === 'figure' || kind === 'table')
      ? pageNumbering(geometry, location.page)
      : undefined;
  const paired =
    geometry && ['aligned', 'repaired', 'assigned', 'grouped'].includes(geometry.state);
  const conflict = !paired && kind === 'figure' ? conflictingCaptions(body, label) : undefined;
  const reason =
    geometry?.state === 'cross_caption'
      ? 'cross_caption'
      : geometry?.sharedDisplay
        ? 'shared_formula_display'
        : geometry?.sharedCaption
          ? 'shared_caption'
          : geometry?.duplicateLabel && (!numbering || location?.addressed)
            ? 'duplicate_label'
            : geometry?.state === 'unlocated'
              ? 'caption_not_located'
              : geometry?.state === 'incomplete'
                ? 'incomplete_parent'
                : geometry?.state === 'panel'
                  ? 'partial_panel'
                  : geometry?.state === 'ambiguous'
                    ? 'ambiguous_caption'
                    : (conflict?.reason ??
                      (kind !== 'text' && !label ? 'missing_label' : undefined));
  return {
    citationStatus: reason ? ('needs_review' as const) : ('candidate' as const),
    ...(geometry ? { geometry } : {}),
    ...(numbering ? { numbering } : {}),
    ...(reason
      ? {
          citationWarning: conflict ?? {
            reason,
            instruction: 'Check the complete PDF page before citing this object.',
          },
        }
      : {}),
  };
}

export function wrongAddress(q: string, kind: string, label: string | null) {
  return locations(q).some(
    (where) => where.kind !== kind || !label || where.label !== canonicalLabel(label),
  );
}

export function needsContext(q: string) {
  return /\b(?:defin\w+|meaning|conditions?|exclude\w*|averag(?:ing|ed)|failures?|thresholds?|assumptions?)\b|定义|排除|判据|统计口径|适用条件|失败样本|如何计算|阈值/i.test(
    q,
  );
}
export function needsDetail(kind: string, q: string, box?: number[], grid?: string[][]) {
  if (kind === 'text' || !box) return false;
  if (
    /图例|刻度|坐标轴|横轴|纵轴|标注|颜色|小字|局部|下标|读数|legend|axis|tick label|subscript|color/i.test(
      q,
    )
  )
    return true;
  const w = box[2]! - box[0]!,
    h = box[3]! - box[1]!;
  if (kind === 'table')
    return !grid?.length || grid.some((r) => r.length > 9 || r.length !== grid[0]?.length);
  return kind === 'formula' ? h < 28 || w < 130 : w < 235 || h < 95;
}

export function looksVisual(q: string) {
  const color =
    /红色|蓝色|橙色|黄色|绿色|紫色|浅灰|黑白|灰色|\b(?:red|blue|yellow|green|purple|gr[ae]y|orange|black|white)\b/iu;
  const shape =
    /虚线|柱状|柱图|曲线|圆点|线条|散点|矩形|网格|面板|并排|照片|三角形|色块|\b(?:grid|dashed|bars?|dots?|panels?|photograph|triang\w*|rectang\w*|curves?|lines?)\b/iu;
  return color.test(q) && shape.test(q) && !locator(q) && !/\b[A-Z]{3,}\b/.test(q);
}

// An operator can register an offline, in-process CPU encoder at startup.
// Neither module paths nor model identifiers are accepted from a tool caller.
export type VisualScores = Map<string, { sha: string; score: number }>;
let encoder: ((text: string) => Promise<VisualScores>) | undefined;
export function registerFigureEncoder(fn: NonNullable<typeof encoder>) {
  encoder = fn;
}
export function visualEncoder() {
  return encoder;
}

type Rerank = (query: string, candidates: string[]) => Promise<number[]>;
let rescore: Rerank | undefined;
export function registerEvidenceReranker(fn: Rerank) {
  rescore = fn;
}
export function evidenceReranker() {
  return rescore;
}
export function descriptiveQuery(q: string) {
  if (locator(q) || /["“”]|\d+\.\d+|[_^=]/.test(q)) return false;
  return (
    (q.match(/\p{Script=Han}/gu) ?? []).length >= 7 || (q.match(/[a-z]{2,}/gi) ?? []).length >= 6
  );
}
