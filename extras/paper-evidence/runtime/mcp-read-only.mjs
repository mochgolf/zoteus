// Zoteus 1.26.2 leaves its index management tool in read-only mode.
// The two MCP clients get read-only tools only. The owner runs 'zoteus index' locally.
import { isMainThread } from 'node:worker_threads';
if (isMainThread) {
  if (process.env.ZOTEUS_READ_ONLY !== 'true' || process.env.ZOTEUS_ALLOW_DELETE !== 'false')
    throw new Error('Read-only profile required');
  const { tools } = await import('./dist/tools/index.js');
  for (let i = tools.length - 1; i >= 0; --i) {
    const { name, annotations } = tools[i];
    if (name === 'zotero_index' || annotations?.readOnlyHint !== true || annotations?.destructiveHint)
      tools.splice(i, 1);
  }
}
