// Run from an isolated directory using the same local embedding profile as the snapshot.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const base = process.argv[2]
  ? pathToFileURL(resolve(process.argv[2]) + '/')
  : new URL('../../', import.meta.url);
const { loadConfig } = await import(new URL('dist/config.js', base));
const { createEmbeddingProvider, embedderIdentity } = await import(
  new URL('dist/features/search/embeddings.js', base)
);
const config = loadConfig();
if (
  config.embeddings !== 'local' ||
  process.env.HF_HUB_OFFLINE !== '1' ||
  process.env.CUDA_VISIBLE_DEVICES !== '' ||
  process.env.HIP_VISIBLE_DEVICES !== ''
) {
  throw Error('Use offline local embeddings with GPU visibility disabled');
}
const questions = JSON.parse(readFileSync('private/vision.json', 'utf8'));
const { provider } = createEmbeddingProvider(config);
if (!provider) throw Error('Missing local model');
try {
  for (const [id, , text] of questions) {
    const start = performance.now();
    const [v] = await provider.embed([text], 'query');
    if (!v?.length || !v.every(Number.isFinite) || Math.abs(Math.hypot(...v) - 1) > 0.005)
      throw Error('Invalid query vector');
    console.log(JSON.stringify([id, performance.now() - start, v, embedderIdentity(provider)]));
  }
} finally {
  await provider.close?.();
}
