import { z } from 'zod';
import {
  okLibraryContent,
  type ToolDefinition,
  type ImageToolHandlerResult,
  type ToolContext,
} from '../registry/registry.js';
import { openEvidence, searchEvidence, getEvidence } from '../features/search/evidence.js';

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

const find: ToolDefinition = {
  name: 'zotero_search_evidence',
  title: 'Search the local PDF snapshot for equations, tables or figures',
  description:
    'Find pages by meaning, symbols, values, plot labels or captions in the explicitly indexed subset. Supply kind for precise matches. Default hybrid uses offline Docling and selective MinerU. Figures are found from text, not pixels. Pages are 1-based PDF pages, boxes in PDF points from the top left. Use zotero_get_evidence on a returned id for the source crop and structured content. Always verify values on the original. For all-library discovery use zotero_semantic_search.',
  annotations,
  inputSchema: {
    q: z.string().trim().min(1).max(1024),
    kind: z.enum(['formula', 'figure', 'table']).optional(),
    variant: z
      .enum(['native', 'layout', 'hybrid'])
      .optional()
      .describe(
        'native returns original text passages. layout uses Docling alone. hybrid is the default.',
      ),
    mode: z.enum(['auto', 'keyword', 'semantic']).optional(),
    limit: z.number().int().min(1).max(15).optional(),
  },
  handler: async (args, ctx) => {
    const variant = args.variant ?? 'hybrid';
    const mode = args.mode ?? 'auto';
    if (variant === 'native' && args.kind)
      return error('Native text has no object type. Omit kind.');
    const db = local(ctx);
    try {
      const vector =
        mode === 'keyword' ? undefined : (await ctx.search.embed([args.q], 'query'))[0];
      const hits = searchEvidence(db, { ...args, variant, mode, limit: args.limit ?? 5 }, vector);
      const attachments = db
        .prepare('SELECT count(*) AS n FROM complete WHERE variant=?')
        .get(variant)?.n;
      return okLibraryContent(
        { hits, attachments, variant, mode, snapshot: true },
        `Local PDF evidence, ${hits.length} page matches from ${attachments} indexed attachments.`,
      );
    } finally {
      db.close();
    }
  },
};

const read: ToolDefinition<ImageToolHandlerResult> = {
  name: 'zotero_get_evidence',
  title: 'Read a PDF object and its source crop',
  description:
    'Read by id returned from zotero_search_evidence. Returns local snapshot data including LaTeX when available, table grid or caption, SHA-256 and original source crop. samePage lists up to 12 other objects of the same kind on that page. Reuse their ids if the first hit is an adjacent equation or panel. Inline PNG up to 3 MiB. No file paths or URLs accepted. Use the PDF to verify automatic extraction.',
  annotations,
  inputSchema: { id: z.string().regex(/^[0-9a-f]{32}$/), inline: z.boolean().optional() },
  handler: async ({ id, inline }, ctx) => {
    const db = local(ctx);
    try {
      const object = getEvidence(db, id, inline ?? true);
      if (!object) return error('Unknown evidence id in this snapshot.');
      const result = okLibraryContent(
        { ...object.result, inlineImage: !!object.png },
        'Local PDF evidence. Check the original before citing.',
      );
      return object.png
        ? {
            ...result,
            content: [
              ...result.content,
              { type: 'image', data: object.png, mimeType: 'image/png' },
            ],
          }
        : result;
    } finally {
      db.close();
    }
  },
};

export const evidenceTools = [find, read];
