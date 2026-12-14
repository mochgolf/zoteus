// Short-lived offline job. Never invoked by the MCP server.
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../../dist/config.js';
import {
  createEmbeddingProvider,
  embedderIdentity,
} from '../../dist/features/search/embeddings.js';

const [path, part = '0', count = '1'] = process.argv.slice(2);
const config = loadConfig();
if (config.embeddings !== 'local' || process.env.HF_HUB_OFFLINE !== '1') {
  throw Error('Evidence embedding requires the offline local provider');
}
const { provider } = createEmbeddingProvider(config);
if (!provider || !path) throw Error('Missing local model or evidence path');
const db = new DatabaseSync(path);
try {
  db.exec('PRAGMA busy_timeout=60000');
  if (
    db.prepare("SELECT value FROM meta WHERE key='embedder'").get()?.value !==
    embedderIdentity(provider)
  ) {
    throw Error('Snapshot/model mismatch');
  }
  const write = db.prepare('UPDATE vectors SET vector=? WHERE digest=? AND vector IS NULL');
  const rows = db
    .prepare(
      'SELECT digest,body FROM vectors WHERE vector IS NULL AND rowid % ? = ? ORDER BY rowid',
    )
    .all(Number(count), Number(part));
  console.log('pending', rows.length);
  const start = performance.now();
  let n = 0;
  for (const row of rows) {
    const [v] = await provider.embed([row.body], 'passage');
    if (!v?.length || !v.every(Number.isFinite) || Math.abs(Math.hypot(...v) - 1) > 0.005)
      throw Error('Invalid vector');
    write.run(Buffer.from(Float32Array.from(v).buffer), row.digest);
    n++;
    if (n === 1 || n % 50 === 0 || n === rows.length)
      console.log('encoded', n, 'seconds', (performance.now() - start) / 1000);
  }
} finally {
  db.close();
  await provider.close?.();
}
