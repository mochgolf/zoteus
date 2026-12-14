// Local, CPU-only Zoteus 1.26.2 profile for this single checkpoint.
// Loaded by Node --import and resolved by ZOTEUS_TRANSFORMERS_PATH. No upstream edits.
import { createRequire } from 'node:module';
import { isMainThread } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
const id = 'onnx-community/Qwen3-Embedding-0.6B-ONNX';
if (isMainThread) {
  const { MODEL_POOLING } = await import('../../dist/features/search/embeddings.js');
  // Include #last_token in the on-disk index identity to prevent incompatible reuse.
  MODEL_POOLING[id] = 'last_token';
}
export async function pipeline(task, model, options) {
  if (task !== 'feature-extraction' || model !== id || options?.dtype !== 'q8')
    throw Error('This profile only serves the pinned Qwen3 embedding model in q8.');
  const hf = createRequire(new URL('../package.json', import.meta.url))('@huggingface/transformers');
  hf.env.allowRemoteModels = false;
  hf.env.localModelPath = fileURLToPath(new URL('../models/', import.meta.url));
  hf.env.useFSCache = false;
  const encode = await hf.pipeline(task, id, {
    device: 'cpu', dtype: 'q8', local_files_only: true,
    session_options: { intraOpNumThreads: 4, interOpNumThreads: 1,
      extra: { session: { intra_op: { allow_spinning: '0' }, inter_op: { allow_spinning: '0' } } } }
  });
  encode.tokenizer.padding_side = 'left';
  // Bound the size of an individual CPU work item. Zoteus indexes text in chunks.
  const tokenize = encode.tokenizer;
  encode.tokenizer = (texts, opts) => tokenize(texts, { ...opts, max_length: 2048, truncation: true });
  return async (batch, opts) => {
    if (opts.pooling !== 'last_token' || !opts.normalize) throw Error('Unexpected pooling configuration');
    // Zoteus passes the role via its configurable E5 tags. Strip both tags before encoding.
    const texts = batch.map(text => {
      if (text.startsWith('passage: ')) return text.slice(9);
      if (text.startsWith('query: ')) return 'Instruct: Given a scientific literature query, retrieve relevant research papers and passages that answer the query\nQuery:' + text.slice(7);
      throw Error('Expected an explicit query or passage tag from Zoteus');
    });
    return encode(texts, { pooling: 'last_token', normalize: true });
  };
}
