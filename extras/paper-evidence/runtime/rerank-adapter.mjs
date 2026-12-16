// Optional CPU cross-encoder for short lists. Loads on the first eligible query.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMainThread } from 'node:worker_threads';
const require = createRequire(new URL('./embeddings/package.json', import.meta.url));
const dir = process.env.ZOTEUS_RERANK_MODEL;
async function load() {
  if (
    process.env.CUDA_VISIBLE_DEVICES !== '' ||
    process.env.HIP_VISIBLE_DEVICES !== '' ||
    process.env.HF_HUB_OFFLINE !== '1' ||
    process.env.ZOTEUS_READ_ONLY !== 'true'
  )
    throw Error('Local read-only CPU profile required');
  const { PreTrainedTokenizer } = require('@huggingface/transformers');
  const { InferenceSession, Tensor } = require('onnxruntime-node');
  const read = (name) => JSON.parse(readFileSync(join(dir, name + '.json'), 'utf8'));
  const tokenizer = new PreTrainedTokenizer(read('tokenizer'), read('tokenizer_config'));
  const session = await InferenceSession.create(join(dir, 'model_int8.onnx'), {
    executionProviders: ['cpu'],
    intraOpNumThreads: 4,
    interOpNumThreads: 1,
  });
  return async (q, docs) => {
    const pairs = tokenizer(
      docs.map(() => q),
      { text_pair: docs, padding: true, truncation: true, max_length: 96 },
    );
    const feeds = {};
    for (const key of session.inputNames) {
      const t = pairs[key];
      if (!t) throw Error('Incompatible reranker input');
      feeds[key] = new Tensor('int64', t.data, t.dims);
    }
    const result = await session.run(feeds);
    return Array.from(result[session.outputNames[0]].data, Number);
  };
}
if (isMainThread && dir) {
  const { registerEvidenceReranker } = await import('./dist/features/search/evidence-adaptive.js');
  let ready;
  registerEvidenceReranker(async (q, docs) => (await (ready ??= load()))(q, docs));
}
