import type { ImageContent, ImageToolHandlerResult } from '../../registry/registry.js';
import { LIBRARY_CONTENT_PROVENANCE } from '../../registry/registry.js';
import { createHash } from 'node:crypto';
import {
  containsTerm,
  panelCaptions,
  type EvidenceCheck,
  type Verification,
} from './scientific.js';

export type Field =
  | 'caption'
  | 'panelCaptions'
  | 'image'
  | 'content'
  | 'references'
  | 'context'
  | 'headers'
  | 'units'
  | 'notes';
export interface ReadPlan extends EvidenceCheck {
  q?: string;
  detailQuery?: string;
  rerank?: boolean;
  fields?: Field[];
  rows?: number[];
  columns?: number[];
  held?: string[];
  reread?: boolean;
  budget?: number;
  inline?: boolean;
  context?: boolean;
  panel?: string;
  region?: [number, number, number, number];
  quality?: 'high' | 'preview' | 'auto';
}
export const guidance =
  'If support is incomplete, read another ID with the same question and conditions, inspect the parent or use zotero_pdf_images and zotero_get_fulltext on the original and adjacent pages. Empty results do not prove absence.';

// Preserve the text mirror for clients that discard structuredContent, without indentation.
export function packet(
  data: Record<string, unknown>,
  images: ImageContent[] = [],
): ImageToolHandlerResult {
  const structuredContent = { ...data, provenance: LIBRARY_CONTENT_PROVENANCE };
  return {
    structuredContent,
    content: [{ type: 'text', text: JSON.stringify(structuredContent) }, ...images],
  };
}

function table(grid: string[][], plan: ReadPlan, wants: Set<Field>, missing: Set<string>) {
  const width = Math.max(0, ...grid.map((r) => r.length));
  const height = grid.length;
  const selected = (indices: number[] | undefined, n: number) => {
    const ids = indices ? [...new Set(indices)] : Array.from({ length: n }, (_, i) => i + 1);
    if (ids.some((i) => i > n)) missing.add('out_of_range');
    return ids.filter((i) => i <= n);
  };
  const columns = selected(plan.columns, width);
  const rows = selected(plan.rows, height);
  const first = grid.findIndex((row) => row.slice(1).some((c) => /^[+−-]?\d/.test(c.trim())));
  const end = first < 0 ? 1 : first;
  const heads = grid.slice(0, end).map((row) => columns.map((i) => row[i - 1] ?? null));
  const units = heads.flatMap((row, i) =>
    row.flatMap((v, j) => {
      const match = v?.match(/\(([^()]*)\)|\[([^\]]*)\]|%/);
      return match ? [{ row: i + 1, column: columns[j], text: match[0] }] : [];
    }),
  );
  if (wants.has('units') && !units.length) missing.add('units');
  if (wants.has('headers') && !heads.length) missing.add('headers');
  return {
    size: [height, width],
    columns,
    ...(wants.has('content')
      ? {
          rows: rows.map((i) => [i, ...columns.map((j) => grid[i - 1]![j - 1] ?? null)]),
          omittedRows: height - rows.length,
        }
      : {}),
    ...(wants.has('headers') ? { inferredHeaders: heads } : {}),
    ...(wants.has('units') ? { possibleUnits: units } : {}),
    omittedColumns: width - columns.length,
  };
}

// Project the verification too. A successful lookup on the complete object
// is never evidence that the supporting text was sent in this response.
export function displayedChecks(check: Verification, out: Record<string, any>) {
  const view = out.table as ReturnType<typeof table> | undefined;
  const at = (row: number, column: number) => {
    if (!view) return;
    const j = view.columns.indexOf(column);
    if (j < 0) return;
    return view.rows?.find((r) => r[0] === row)?.[j + 1] ?? view.inferredHeaders?.[row - 1]?.[j];
  };
  const required = check.required.map(({ term, found, location }) => {
    if (!found || !location) return { term, found: false, location: undefined };
    const { field, index, row, column } = location;
    const value =
      field === 'table'
        ? at(row!, column!)
        : field === 'panelCaptions'
          ? out.panelCaptions?.find((p: { index: number }) => p.index === index)?.text
          : out[field];
    const displayed =
      typeof value === 'string' && containsTerm(value.slice(location.start, location.end), term);
    return { term, found, location, displayed };
  });
  const c = check.cell;
  const cell = c && {
    status: c.status,
    row: c.row,
    column: c.column,
    path: c.path,
    requestSha256: c.requestSha256,
    displayed: !!c.path?.every(([r, j]) => typeof at(r!, j!) === 'string'),
  };
  return {
    ...check,
    required,
    cell,
    ...(required.some((r) => r.found && !r.displayed) ||
    (cell?.status === 'matched' && !cell.displayed)
      ? { supportOmitted: true }
      : {}),
  };
}

// The budget covers extracted content, not provenance, routing metadata or image tokens.
// Never splice serialized JSON or split a number inside a table cell.
export function project(data: Record<string, any>, plan: ReadPlan, limit: number) {
  const fields = new Set<Field>(plan.fields ?? ['caption', 'content', 'image']);
  if (plan.context) fields.add('context');
  if (plan.inline === false) fields.delete('image');
  const detail = data.detail;
  const missing = new Set<string>(),
    truncated = new Set<string>();
  const out: Record<string, unknown> = {
    state: 'source_verified',
    id: data.id,
    itemKey: data.itemKey,
    attachmentKey: data.attachmentKey,
    sha256: data.sha256,
    page: data.page,
    kind: data.kind,
    label: data.label,
    ...(data.numbering ? { numbering: data.numbering } : {}),
    box: data.box,
    ...(data.bodyBox ? { bodyBox: data.bodyBox, numberBox: data.numberBox } : {}),
    parse: data.parseStatus,
    claim: 'unverified',
    ...(data.lastPage !== data.page ? { lastPage: data.lastPage } : {}),
    ...(data.panels ? { panels: data.panels } : {}),
    ...(data.region || data.panel
      ? { region: data.region, panel: data.panel, parentId: data.id }
      : {}),
    ...(data.geometry ? { geometry: data.geometry.state } : {}),
    integrity: data.region
      ? 'partial_region'
      : data.parseStatus === 'needs_review'
        ? 'needs_review'
        : 'machine_extracted',
  };
  let left = limit;
  const write = (field: string, value: unknown) => {
    if (!value || (Array.isArray(value) && !value.length)) {
      missing.add(field);
      return;
    }
    const n = JSON.stringify(value).length;
    if (n <= left) {
      out[field] = value;
      left -= n;
      return;
    }
    truncated.add(field);
    if (typeof value === 'string' && left > 20) {
      let end = left - 3;
      while (JSON.stringify(value.slice(0, end) + '…').length > left) end = Math.floor(end * 0.9);
      const excerpt = value.slice(0, end).replace(/\S+$/u, '');
      if (excerpt) {
        out[field] = excerpt + '…';
        left = 0;
      }
    }
  };
  const caption =
    fields.has('caption') && (plan.fields || data.kind === 'figure' || data.kind === 'table');
  const named = data.panel;
  if (caption && !named) write('caption', data.caption);
  if (data.kind === 'figure' && (caption || fields.has('panelCaptions'))) {
    const panels = panelCaptions(detail)
      .map((p, i) => ({ ...p, index: i + 1 }))
      .filter((p) => !named || p.name === named);
    const shown: typeof panels = [],
      omitted: (string | number)[] = [];
    let cost = 2;
    for (const p of panels) {
      const n = JSON.stringify(p).length + (shown.length ? 1 : 0);
      if (cost + n <= left) {
        shown.push(p);
        cost += n;
      } else omitted.push(p.name ?? p.index);
    }
    if (shown.length) write('panelCaptions', shown);
    if (omitted.length) {
      out.omittedPanels = omitted;
      truncated.add('panelCaptions');
    }
    if (!panels.length && (named || fields.has('panelCaptions'))) missing.add('panelCaptions');
  }
  if (caption && named) write('caption', data.caption);
  if (
    data.kind === 'table' &&
    ['content', 'headers', 'units'].some((f) => fields.has(f as Field))
  ) {
    const grid = detail.grid;
    if (!grid?.length) missing.add('grid');
    else {
      const view = table(grid, plan, fields, missing);
      if (view.rows) {
        const all = view.rows;
        view.rows = [];
        let cost = JSON.stringify(view).length;
        for (const row of all) {
          cost += JSON.stringify(row).length + 1;
          if (cost + 8 > left) {
            truncated.add('table');
            break;
          }
          view.rows.push(row);
        }
        view.omittedRows = grid.length - view.rows.length;
      }
      write('table', view);
    }
  } else if (fields.has('content') && data.kind !== 'figure') {
    write('content', data.kind === 'text' ? data.body : detail.latex || detail.raw);
  }
  if (fields.has('notes')) write('notes', detail.notes);
  if (fields.has('references')) write('references', data.references);
  if (fields.has('context')) {
    write('context', data.context?.passages);
    if (data.context?.truncated) truncated.add('context');
  }
  if (data.verification) out.verification = displayedChecks(data.verification, out);
  if (missing.size) out.missing = [...missing];
  if (truncated.size) out.truncated = [...truncated];
  return { out, used: limit - left };
}

export type ReadTask = { id: string; plan: ReadPlan };
export async function collect(
  tasks: ReadTask[],
  options: ReadPlan,
  read: (task: ReadTask) => Promise<ImageToolHandlerResult>,
) {
  const unique = [...new Map(tasks.map((t) => [t.id, t])).values()];
  const held = options.reread
    ? []
    : unique.filter((t) => options.held?.includes(t.id)).map((t) => t.id);
  const todo = unique.filter((t) => !held.includes(t.id));
  const evidence: Record<string, unknown>[] = [],
    gaps: Record<string, unknown>[] = [],
    images: ImageContent[] = [];
  const pending: {
    data: Record<string, unknown>;
    plan: ReadPlan;
    media: Record<string, unknown>;
    projection: ReturnType<typeof project>;
  }[] = [];
  let budget = options.budget ?? 6000,
    bytes = 3145728;
  for (const task of todo) {
    const { id, plan } = task;
    const wantImage = plan.inline !== false && (!plan.fields || plan.fields.includes('image'));
    const result = await read({ id, plan: { ...plan, inline: wantImage && bytes > 0 } });
    const data = result.structuredContent;
    if (!data?.id || result.isError) {
      const reason = data?.reason ?? 'read_failed';
      gaps.push({
        state: 'gap',
        id,
        reason,
        page: data?.page,
        attachmentKey: data?.attachmentKey,
        verification: data?.verification
          ? displayedChecks(data.verification as Verification, {})
          : undefined,
        ...(result.isError ? { message: result.content.find((v) => v.type === 'text')?.text } : {}),
        next: reason === 'unmet_conditions' ? 'inspect_alternative' : 'inspect_original',
      });
      continue;
    }
    const media: Record<string, unknown> = {};
    if (wantImage && data.kind !== 'text') {
      const pic = result.content.find((v): v is ImageContent => v.type === 'image');
      if (pic && Buffer.byteLength(pic.data, 'base64') <= bytes) {
        bytes -= Buffer.byteLength(pic.data, 'base64');
        images.push(pic);
        media.image = images.length;
        media.imageSha256 = createHash('sha256')
          .update(Buffer.from(pic.data, 'base64'))
          .digest('hex');
        media.mode = data.readMode ?? 'preview';
      } else media.imageOmitted = pic || !bytes ? 'image_budget' : 'unavailable';
    }
    pending.push({ data, plan, media, projection: project(data, plan, budget) });
  }
  // Satisfy small requests first, then share the remainder among larger
  // ones. Only allocation order changes. Image indices follow the requests.
  const demand = ({ projection }: (typeof pending)[number]) =>
    projection.out.truncated ? Infinity : projection.used;
  const allocation = [...pending].sort((a, b) => demand(a) - demand(b));
  for (const [index, item] of allocation.entries()) {
    const share = Math.floor(budget / (allocation.length - index));
    if (item.projection.used > share) item.projection = project(item.data, item.plan, share);
    budget -= item.projection.used;
  }
  for (const { projection, media } of pending) {
    const out = { ...projection.out, ...media };
    if (
      ![
        'caption',
        'panelCaptions',
        'image',
        'table',
        'content',
        'notes',
        'references',
        'context',
      ].some((k) => k in out)
    ) {
      gaps.push({
        ...out,
        state: 'gap',
        reason: 'requested_content_missing',
        next: 'inspect_original',
      });
    } else evidence.push(out);
  }
  return {
    data: {
      evidence,
      ...(gaps.length ? { gaps } : {}),
      ...(held.length ? { held } : {}),
      ...(gaps.length ||
      evidence.some(
        (e) =>
          e.truncated ||
          e.missing ||
          e.imageOmitted ||
          (e.verification as { supportOmitted?: boolean })?.supportOmitted,
      )
        ? { next: guidance }
        : {}),
    },
    images,
  };
}
