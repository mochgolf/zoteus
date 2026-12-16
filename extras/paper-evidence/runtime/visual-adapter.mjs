// Optional local preload. Install in the same root as dist/. Nothing is loaded in workers.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMainThread } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
const require = createRequire(new URL('./embeddings/package.json', import.meta.url));
const model = process.env.ZOTEUS_VISUAL_MODEL;
const pictures = process.env.ZOTEUS_VISUAL_INDEX;
async function load() {
  if (
    process.env.CUDA_VISIBLE_DEVICES !== '' ||
    process.env.HIP_VISIBLE_DEVICES !== '' ||
    process.env.HF_HUB_OFFLINE !== '1' ||
    process.env.ZOTEUS_READ_ONLY !== 'true'
  )
    throw Error('Visual retrieval requires local read-only CPU profile');
  const { PreTrainedTokenizer } = require('@huggingface/transformers');
  const { InferenceSession, Tensor } = require('onnxruntime-node');
  const read = (name) => JSON.parse(readFileSync(join(model, name + '.json'), 'utf8'));
  const tokenizer = new PreTrainedTokenizer(read('tokenizer'), read('tokenizer_config'));
  const session = await InferenceSession.create(join(model, 'text.onnx'), {
    executionProviders: ['cpu'],
    intraOpNumThreads: 4,
    interOpNumThreads: 1,
  });
  const check = read('check');
  const embed = async (q, i) => {
    const input = tokenizer(q.toLowerCase(), {
      padding: 'max_length',
      max_length: 64,
      truncation: true,
    }).input_ids.data;
    if (
      input.length !== 64 ||
      (i !== undefined && input.some((t, j) => Number(t) !== check.ids[i][j]))
    )
      throw Error('Tokenizer mismatch');
    const result = await session.run({ input_ids: new Tensor('int64', input, [1, 64]) });
    return result.features.data;
  };
  for (const [i, q] of check.prompts.entries()) {
    const v = await embed(q, i);
    if (
      v.length !== check.features[i].length ||
      v.some((x, j) => !Number.isFinite(x) || Math.abs(x - check.features[i][j]) > 1e-4)
    )
      throw Error('Visual tower check failed');
  }
  return { embed, sha: check.fingerprint };
}
if (isMainThread && model && pictures) {
  const { registerFigureEncoder } = await import('./dist/features/search/evidence-adaptive.js');
  let ready;
  registerFigureEncoder(async (q) => {
    const state = await (ready ??= load());
    const v = await state.embed(q);
    const db = new DatabaseSync(pictures, { readOnly: true });
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF');
      if (db.prepare('SELECT fingerprint FROM model').get()?.fingerprint !== state.sha)
        throw Error('Visual model mismatch');
      const result = new Map();
      for (const row of db.prepare('SELECT id,sha,vector FROM pictures').iterate()) {
        if (row.vector.byteLength !== 4 * v.length) throw Error('Visual vector mismatch');
        const b = new DataView(row.vector.buffer, row.vector.byteOffset, row.vector.byteLength);
        let score = 0;
        for (let i = 0; i < v.length; i++) score += v[i] * b.getFloat32(i * 4, true);
        result.set(row.id, { sha: row.sha, score });
      }
      return result;
    } finally {
      db.close();
    }
  });
}
