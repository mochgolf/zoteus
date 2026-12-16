import { pdfRead, pdfRequest } from '../features/search/evidence-pdf.js';
import {
  collect,
  displayedChecks,
  guidance,
  packet,
  type ReadTask,
  type ReadPlan,
} from '../features/search/evidence-packet.js';
import type { DatabaseSync } from 'node:sqlite';
import {
  literalRequest,
  subjectQuery,
  namedPanel,
  panelRegion,
} from '../features/search/evidence-constraints.js';
import {
  descriptiveQuery,
  looksVisual,
  needsContext,
  needsDetail,
  visualEncoder,
  wrongAddress,
} from '../features/search/evidence-adaptive.js';
import { renderPdfPages } from '../features/fulltext/pdf-images.js';
import { DEFAULT_PRECISE_MAX_BYTES } from '../features/fulltext/pdf-pages.js';
import { verifiedPdf, type Source } from '../features/search/evidence-sources.js';
import { contextPassages } from '../features/search/evidence-passages.js';
import {
  locator,
  locations,
  withoutLocations,
  verifyObject,
  type Verification,
} from '../features/search/scientific.js';
import { z } from 'zod';
import {
  okLibraryContent,
  type ToolDefinition,
  type ImageToolHandlerResult,
  type ToolContext,
} from '../registry/registry.js';
import {
  openEvidence,
  searchEvidence,
  getEvidence,
  adaptiveSearch,
  citationConflicts,
} from '../features/search/evidence.js';

const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const error = (text: string) => ({ isError: true, content: [{ type: 'text' as const, text }] });

function local(ctx: ToolContext) {
  const { config, search } = ctx;
  if (
    !config.evidencePath ||
    ctx.remoteCaller ||
    ctx.zoteroUserId !== undefined ||
    !config.readOnly ||
    config.local !== 'on' ||
    config.embeddings !== 'local' ||
    search.embedderConfigured !== 'local'
  ) {
    throw Error('PDF evidence requires a local read-only stdio session.');
  }
  return openEvidence(config.evidencePath, search.embedderId);
}

const term = z.string().trim().min(1).max(128);
const conditions = {
  required: z
    .array(term)
    .max(12)
    .optional()
    .describe(
      'Mandatory literal terms in the object itself. Use for named conditions, not inferred meaning.',
    ),
  cell: z
    .object({ row: z.array(term).min(1).max(5), column: z.array(term).min(1).max(5), value: term })
    .optional()
    .describe(
      'Require a unique table cell. Provide exact row and column labels and signed value with unit.',
    ),
};
const query = z.string().trim().min(1).max(1024);
const objectId = z.string().regex(/^[0-9a-f]{32}$/);
const indices = z.array(z.number().int().min(1).max(10000)).min(1).max(48).optional();
const shape = {
  fields: z
    .array(
      z.enum([
        'caption',
        'panelCaptions',
        'image',
        'content',
        'references',
        'context',
        'headers',
        'units',
        'notes',
      ]),
    )
    .min(1)
    .max(9)
    .optional()
    .describe(
      'caption includes extracted panel text. panelCaptions reads only panel text. content selects passage, formula or grid. Image numbers are 1-based in response order.',
    ),
  rows: indices,
  columns: indices,
  held: z
    .array(objectId)
    .max(128)
    .optional()
    .describe('Already held IDs to skip. Send reread to override.'),
  reread: z.boolean().optional(),
  budget: z
    .number()
    .int()
    .min(128)
    .max(32000)
    .optional()
    .describe('Extracted text character budget after deduplication. Excludes metadata and images.'),
};
const find: ToolDefinition<ImageToolHandlerResult> = {
  name: 'zotero_search_evidence',
  title: 'Search the local PDF snapshot for equations, tables or figures',
  description:
    'Search indexed PDFs by topic or label. view=locate gives short non-citable pointers including same-page and cross-paper alternatives. view=evidence reads one admitted top pointer per query. Review competing_objects or topic_conflict before reading by ID. topicRank is the position before literal filters. Check numbering.section and page for restarted appendix numbering. With itemKey and a unique label (Fig. 3, Eq. 4), read in one call. q accepts up to five questions sharing scope. Omit view for legacy page hits. Inspect coverage and literal conditions. Check numbers, units, definitions and experimental conditions on originals. ' +
    guidance,
  annotations,
  inputSchema: {
    q: z.union([query, z.array(query).min(1).max(5)]),
    view: z.enum(['locate', 'evidence']).optional(),
    ...shape,
    ...conditions,
    reviewAlternative: z
      .boolean()
      .optional()
      .describe(
        'Return at most one additional same-paper object for a close or flagged match. Read separately with the original query. Do not combine sources.',
      ),
    rerank: z
      .boolean()
      .optional()
      .describe('Disable to skip the optional offline CPU reranker on descriptive queries.'),
    intent: z
      .enum(['auto', 'text', 'appearance'])
      .optional()
      .describe(
        'Appearance uses the optional CPU image index for visual descriptions only. Auto keeps ordinary topics on text.',
      ),
    kind: z.enum(['formula', 'figure', 'table']).optional(),
    variant: z
      .enum(['native', 'layout', 'hybrid'])
      .optional()
      .describe(
        'native returns original text passages. layout uses Docling alone. hybrid is the default.',
      ),
    mode: z.enum(['auto', 'keyword', 'semantic']).optional(),
    itemKey: z
      .string()
      .regex(/^[A-Z0-9]{8}$/)
      .optional()
      .describe('Optional hard restriction to one known item.'),
    policy: z
      .enum(['balanced', 'strict', 'explore'])
      .optional()
      .describe(
        'Balanced abstains on weak support. Strict also withholds conflicting figure captions. Explore shows nearest candidates even on weak support.',
      ),
    limit: z.number().int().min(1).max(15).optional(),
  },
  handler: async (input, ctx) => {
    const db = local(ctx);
    try {
      const compact =
        input.view ||
        Array.isArray(input.q) ||
        Object.keys(shape).some((k) => input[k] !== undefined);
      const questions: string[] = Array.isArray(input.q) ? input.q : [input.q];
      if (!compact) return await lookup(input, ctx, db, false);
      const extract = (input.view ?? (input.fields ? 'evidence' : 'locate')) === 'evidence';
      const queries = [],
        leads = new Map<string, unknown>(),
        reads: ReadTask[] = [];
      let scope;
      for (const q of questions) {
        const found = await lookup({ ...input, q }, ctx, db, true);
        if (found.isError) return found;
        const data = found.structuredContent!;
        const pointers = data.leads as {
          id: string;
          score: number;
          basis: string;
          lowConfidence?: boolean;
          reranked?: boolean;
          matchingOperations?: string[];
          nominated?: boolean;
          initialScore?: number;
          topicRank?: number;
          warning?: string;
        }[];
        // Keep query-specific confidence and topic rank off shared candidates.
        const matches = pointers.map((pointer) => {
          const {
            id,
            score,
            basis,
            lowConfidence,
            reranked,
            matchingOperations,
            nominated,
            initialScore,
            topicRank,
            warning,
            ...object
          } = pointer;
          const conflict = warning === 'topic_conflict';
          leads.set(
            id,
            questions.length === 1
              ? pointer
              : { id, ...object, ...(!conflict && warning ? { warning } : {}) },
          );
          return {
            score,
            basis,
            lowConfidence,
            reranked,
            matchingOperations,
            nominated,
            initialScore,
            topicRank,
            ...(conflict ? { warning } : {}),
          };
        });
        scope = { indexed: data.indexed, verified: data.attachments, excluded: data.excluded };
        const first = (data.hits as { id: string; verification?: Verification }[])[0];
        const selected =
          extract &&
          !data.gap &&
          input.policy !== 'explore' &&
          first &&
          pointers[0]?.id === first.id
            ? first.id
            : undefined;
        if (selected && !reads.some((r) => r.id === selected)) {
          // The per-query search has already applied each literal check on
          // this same read-only snapshot. Do not merge questions on a shared ID.
          reads.push({
            id: selected,
            plan: { ...input, q: questions.length === 1 ? q : undefined },
          });
        }
        queries.push({
          state: pointers.length ? 'candidate' : 'gap',
          ids: pointers.map((p) => p.id),
          ...(questions.length > 1 ? { matches } : {}),
          selected,
          ...(selected && questions.length > 1
            ? { fields: input.fields ?? ['caption', 'content', 'image'] }
            : {}),
          verification: selected && questions.length > 1 ? first?.verification : undefined,
          inferredRequired: data.inferredRequired,
          remaining: data.remaining,
          reason: data.gap,
          ...(data.gap
            ? { next: pointers.length ? 'review_candidates' : 'check_scope_or_original' }
            : {}),
        });
      }
      const result = await readBatch(db, ctx, reads, input);
      for (const query of queries) {
        if (query.verification)
          query.verification = displayedChecks(
            query.verification,
            result.data.evidence.find((e) => e.id === query.selected) ?? {},
          );
      }
      return packet(
        {
          scope,
          queries,
          candidates: [...leads.values()],
          candidatesCitable: false,
          ...(extract ? result.data : {}),
          next: guidance,
        },
        result.images,
      );
    } finally {
      db.close();
    }
  },
};

// A bare address has no independent topic. Do not treat fine-grained
// questions about a number or a unit as the original search description.
function formulaTopic(q: string, detail = '') {
  if (![q, detail].some((x) => locator(x)?.kind === 'formula')) return;
  // A detail alone can carry both only when there is no original query.
  const subject = subjectQuery(withoutLocations(q.trim() || detail), 'formula');
  if (subject && !/^(?:the|in|see|show|what is|请看|见|根据|查看)[.。?？]*$/i.test(subject))
    return subject;
}

async function lookup(
  input: any,
  ctx: ToolContext,
  db: DatabaseSync,
  pointers: boolean,
): Promise<ImageToolHandlerResult> {
  const request = literalRequest(input.q, input.required);
  const args = {
    ...input,
    pointers,
    q: subjectQuery(request.q, input.kind),
    required: request.required,
    panel: namedPanel(request.q),
  };
  const inferred = request.inferred.length ? { inferredRequired: request.inferred } : {};
  const variant = args.variant ?? 'hybrid';
  const mode = args.mode ?? 'auto';
  if (variant === 'native' && args.kind) return error('Native text has no object type. Omit kind.');
  const address = locator(args.q);
  if (
    address?.kind === 'formula' &&
    locations(args.q).some((x) => x.kind !== address.kind || x.label !== address.label)
  )
    return error('Conflicting object addresses. Specify one address per question.');
  // Exact addressing should work even with a cold or unavailable embedding worker.
  const exactOpts = { ...args, variant, mode: 'keyword' as const, limit: args.limit ?? 5 };
  if (args.itemKey && address?.only && variant !== 'native' && args.policy !== 'explore') {
    const direct = searchEvidence(db, exactOpts, undefined, ctx.config.zoteroDataDir);
    if (direct.hits[0]?.route === 'unique_label')
      return okLibraryContent(
        { ...direct, ...inferred, variant, mode, snapshot: true },
        'Unique object address. Conditions still require verification.',
      );
  }
  const encoder = visualEncoder();
  const available =
    !!encoder && mode === 'auto' && variant === 'hybrid' && (!args.kind || args.kind === 'figure');
  if (args.intent === 'appearance' && !available)
    return error(
      'Appearance retrieval requires a configured local image index, hybrid figures and auto mode.',
    );
  const useImages =
    available && (args.intent === 'appearance' || (args.intent !== 'text' && looksVisual(args.q)));
  const pictures = useImages ? await encoder!(args.q) : undefined;
  const vector =
    mode === 'keyword' || pictures ? undefined : (await ctx.search.embed([args.q], 'query'))[0];
  const topic = formulaTopic(args.q);
  let unresolved: Set<string> | undefined;
  if (topic && !pictures && variant !== 'native') {
    const topicVector =
      mode === 'keyword' ? undefined : (await ctx.search.embed([topic], 'query'))[0];
    unresolved = await citationConflicts(
      db,
      ctx.config.zoteroDataDir,
      {
        q: topic,
        rerank: args.rerank,
        kind: 'formula',
        variant,
        mode: mode === 'keyword' ? 'keyword' : 'auto',
        limit: 1,
        itemKey: args.itemKey,
      },
      topicVector,
      true,
    );
  }
  const result = await adaptiveSearch(
    db,
    {
      ...args,
      variant,
      mode,
      kind: pictures ? 'figure' : args.kind,
      pictures,
      unresolved,
      limit: args.limit ?? 5,
    },
    vector,
    ctx.config.zoteroDataDir,
  );
  return okLibraryContent(
    { ...result, ...inferred, variant, mode, snapshot: true },
    result.hits.length
      ? 'Local PDF candidates. Verify against the original before citing.'
      : 'Insufficient verified PDF evidence. This does not prove absence.',
  );
}

const read: ToolDefinition<ImageToolHandlerResult> = {
  name: 'zotero_get_evidence',
  title: 'Read a PDF object and its source crop',
  description:
    'Read one ID or an array of up to six with shared q, required terms and cell. Repeat original conditions on every read. Batch or fields enables compact verified reads. Rows and columns use 1-based grid positions. A verified source is not proof of a claim. Check the full parent before attributing panels. ' +
    guidance,
  annotations,
  inputSchema: {
    ...conditions,
    forCitation: z
      .boolean()
      .optional()
      .describe(
        'Check attribution, address and explicit conditions. A formula number combined with a description also needs independent subject support. Empty evidence is insufficient for citation.',
      ),
    detailQuery: z
      .string()
      .trim()
      .min(1)
      .max(512)
      .optional()
      .describe(
        'Question about the requested fact. Selects detail and context, and checks explicit must-contain clauses.',
      ),
    context: z
      .boolean()
      .optional()
      .describe(
        'Include candidate definitions, scope and exclusions from the same PDF. Defaults on when q is supplied.',
      ),
    quality: z
      .enum(['preview', 'high', 'auto'])
      .optional()
      .describe(
        'Auto selects a preview or CPU detail and requests context only for definitions or conditions. High always re-renders.',
      ),
    panel: z
      .string()
      .regex(/^[a-z]$/)
      .optional()
      .describe(
        'Scope conditions and caption to one panel. Include image for a crop. Mutually exclusive with region.',
      ),
    region: z
      .tuple([
        z.number().min(0).max(1),
        z.number().min(0).max(1),
        z.number().min(0).max(1),
        z.number().min(0).max(1),
      ])
      .optional()
      .describe('Optional panel [left,top,right,bottom] relative to the object, from 0 to 1.'),
    id: z.union([objectId, z.array(objectId).min(1).max(6), z.string().regex(/^[A-Z0-9]{8}$/)]),
    pdf: pdfRequest
      .optional()
      .describe(
        'Optional local PDF bridge. Use one object ID or attachment key for info, keyword window search or physical pages. chart needs a verified figure ID. Geometry estimates require visual checks.',
      ),
    ...shape,
    inline: z.boolean().optional(),
    q: z
      .string()
      .trim()
      .min(1)
      .max(1024)
      .optional()
      .describe('Repeat the search query to rank alternatives.'),
  },
  handler: async (input, ctx) => {
    const db = local(ctx);
    try {
      if (input.pdf) return await pdfRead(db, ctx.config.zoteroDataDir, input.id, input.pdf, input);
      if (typeof input.id === 'string' && /^[A-Z0-9]{8}$/.test(input.id))
        return error('Attachment key requires pdf operation.');
      if (Array.isArray(input.id) || Object.keys(shape).some((k) => input[k] !== undefined)) {
        const ids: string[] = Array.isArray(input.id) ? input.id : [input.id];
        const result = await readBatch(
          db,
          ctx,
          ids.map((id) => ({ id, plan: input })),
          input,
        );
        return packet(result.data, result.images);
      }
      return await readOne(input, ctx, db);
    } finally {
      db.close();
    }
  },
};

async function readBatch(db: DatabaseSync, ctx: ToolContext, tasks: ReadTask[], input: ReadPlan) {
  const topics = new Map<string, Set<string>>();
  return collect(tasks, input, async ({ id, plan }) => {
    try {
      return await readOne(
        {
          ...plan,
          id,
          forCitation: true,
          quality: plan.quality ?? 'auto',
          context: plan.fields?.includes('context') || plan.context || false,
        },
        ctx,
        db,
        true,
        topics,
      );
    } catch (e) {
      if (e instanceof Error && /Source missing|Unverified PDF|PDF content changed/.test(e.message))
        return packet({ state: 'gap', reason: 'source_unverified' });
      throw e;
    }
  });
}

async function readOne(
  {
    id,
    inline,
    q,
    context,
    quality,
    region: explicitRegion,
    panel,
    required,
    cell,
    forCitation,
    detailQuery,
    rerank,
  }: ReadPlan & { id: string; forCitation?: boolean },
  ctx: ToolContext,
  db: DatabaseSync,
  compact = false,
  topics = new Map<string, Set<string>>(),
): Promise<ImageToolHandlerResult> {
  if (panel && (explicitRegion || (!compact && inline === false)))
    return error('Panel requires an inline read without an explicit region.');
  const request = literalRequest(q ?? '', required);
  const precise = literalRequest(detailQuery ?? '', request.required);
  const auto = quality === 'auto';
  const purpose = [q, detailQuery].filter(Boolean).join(' ');
  const includeContext = context ?? (auto ? needsContext(purpose) : !!q);
  const rankedQuery = (auto || compact) && !includeContext ? undefined : q;
  const vector = rankedQuery ? (await ctx.search.embed([rankedQuery], 'query'))[0] : undefined;
  const object = getEvidence(db, id, inline ?? true, ctx.config.zoteroDataDir, rankedQuery, vector);
  if (!object)
    return compact
      ? packet({ reason: 'not_indexed' })
      : error('Unknown evidence id in this snapshot.');
  const data = object.result;
  const targets = new Set([panel, namedPanel(request.q), namedPanel(precise.q)].filter(Boolean));
  const target = panel ?? namedPanel(request.q) ?? namedPanel(precise.q);
  const verification = verifyObject(
    data.detail,
    { required: precise.required, cell, panel: target },
    data.kind === 'text' ? data.body : undefined,
  );
  let blocked =
    data.citationWarning?.reason ??
    (data.numbering && (locator(request.q) || locator(precise.q))
      ? 'duplicate_label'
      : undefined) ??
    (targets.size > 1 ||
    wrongAddress(request.q, data.kind, data.label) ||
    wrongAddress(precise.q, data.kind, data.label)
      ? 'address_mismatch'
      : verification.status === 'insufficient'
        ? 'unmet_conditions'
        : undefined);
  const checking = forCitation || request.inferred.length || precise.inferred.length || target;
  const binding = data.kind === 'formula' ? formulaTopic(request.q, precise.q) : undefined;
  const subject = binding ?? subjectQuery(request.q, data.kind);
  if (
    checking &&
    !blocked &&
    data.kind !== 'text' &&
    (binding || (precise.required?.length && descriptiveQuery(subject)))
  ) {
    const key = JSON.stringify([
      subject,
      !!binding,
      rerank,
      data.itemKey,
      data.kind,
      data.variant,
      precise.required,
      cell,
      target,
    ]);
    let conflicts = topics.get(key);
    if (!conflicts) {
      const embedding =
        vector && rankedQuery === subject
          ? vector
          : (await ctx.search.embed([subject], 'query'))[0];
      if (!embedding) throw Error('Local embedding unavailable');
      conflicts = await citationConflicts(
        db,
        ctx.config.zoteroDataDir,
        {
          q: subject,
          rerank,
          variant: data.variant,
          required: precise.required,
          panel: target,
          cell,
          kind: data.kind,
          itemKey: data.itemKey,
          mode: 'auto',
          limit: 1,
        },
        embedding,
        !!binding,
      );
      topics.set(key, conflicts);
    }
    if (conflicts.has(id)) blocked = binding ? 'formula_identity_unresolved' : 'topic_conflict';
  }
  if (checking && blocked)
    return okLibraryContent(
      {
        decision: 'withheld',
        reason: blocked,
        inlineImage: false,
        ...(compact ? { page: data.page, attachmentKey: data.attachmentKey, verification } : {}),
      },
      'Withhold the citation. Check the original page or request a different object.',
    );
  const region =
    panel && data.box ? panelRegion(data.box, data.detail.parts, panel) : explicitRegion;
  if (panel && !region) return error('Unknown or ambiguous panel. Inspect the parent image.');
  const detail = auto && needsDetail(data.kind, purpose, data.box, data.detail.grid);
  const extra =
    includeContext && data.kind !== 'text'
      ? contextPassages(
          db,
          {
            attachment: data.attachmentKey,
            sha: data.sha256,
            page: data.page,
            body: data.body,
          },
          q ?? '',
          vector,
          4,
        )
      : undefined;
  let render: { width: number; height: number; dpi: number } | undefined;
  if ((quality === 'high' || region || detail) && inline !== false) {
    const box = data.box;
    if (!box || box.length !== 4 || !box.every(Number.isFinite))
      return error('This evidence has no image region.');
    const [x, y, u, v] = region ?? [0, 0, 1, 1];
    if (x >= u || y >= v) return error('Invalid panel bounds.');
    const w = box[2]! - box[0]!,
      h = box[3]! - box[1]!;
    if (w <= 0 || h <= 0) return error('Invalid stored bounds.');
    const pad = region ? 0 : 2.25;
    const area = [
      box[0]! + x * w - pad,
      box[1]! + y * h - pad,
      box[0]! + u * w + pad,
      box[1]! + v * h + pad,
    ] as const;
    const src = db
      .prepare('SELECT * FROM sources WHERE attachment=?')
      .get(data.attachmentKey) as unknown as Source;
    if (!src || src.sha !== data.sha256 || src.item !== data.itemKey)
      return error('Unverified PDF source.');
    const bytes = verifiedPdf(ctx.config.zoteroDataDir, src, DEFAULT_PRECISE_MAX_BYTES);
    const draw =
      bytes &&
      (await renderPdfPages(bytes, {
        pages: [data.page],
        region: area,
        dpi: 432,
        format: 'png',
      }));
    const pic = !draw || 'error' in draw ? undefined : draw.rendered[0];
    if (!pic || pic.bytes.length > 3145728) {
      if (!auto || region || !object.png)
        return error('Unable to render within the inline budget. Use a smaller panel or preview.');
    } else {
      object.png = Buffer.from(pic.bytes).toString('base64');
      render = { width: pic.width, height: pic.height, dpi: pic.dpi };
    }
  }
  const result = okLibraryContent(
    {
      ...data,
      ...(auto
        ? {
            readMode: render ? 'detail' : object.png ? 'preview' : 'text',
            samePage: [],
            moreOnPage: data.moreOnPage || data.samePage.length > 0,
            references: extra || compact ? data.references : data.references.slice(0, 1),
          }
        : {}),
      inlineImage: !!object.png,
      render,
      ...(panel ? { panel, parentId: data.id } : {}),
      ...(request.inferred.length || precise.inferred.length
        ? { inferredRequired: [...new Set([...request.inferred, ...precise.inferred])] }
        : {}),
      region: inline === false && panel ? undefined : region,
      context: extra,
      verification,
    },
    data.citationWarning
      ? 'Unresolved attribution. Withhold citation until the image and caption are verified on the full PDF page.'
      : 'Local source verified. Literal checks do not establish the claim. Inferred context must be checked against the source.',
  );
  return object.png
    ? {
        ...result,
        content: [...result.content, { type: 'image', data: object.png, mimeType: 'image/png' }],
      }
    : result;
}

export const evidenceTools = [find, read];
