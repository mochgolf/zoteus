# Linux CPU pilot runtime

This folder records the operator layer used with the version 1.26.2 source tree. The server runs as a local stdio process. The launch script uses the current user's home and login name in place of the original machine-specific values. It is an example for the layout below. Check the paths before using it.

- [zoteus-stdio.sh](zoteus-stdio.sh) selects the pilot for a stdio session when both the snapshot and the pilot entry point exist. Other invocations, including the owner's local index management commands, use the stock installation.
- [mcp-read-only.mjs](mcp-read-only.mjs) removes the index management tool and tools without non-destructive read-only annotations from the client-facing registry. The server also enforces the read-only configuration. The state directory remains writable for application state.
- [profile.mjs](embeddings/qwen-cpu/profile.mjs) pins the ONNX CPU provider, local weights, q8 quantization, last-token pooling, the query prefix and four intra-op threads. The embedding package has its own [lockfile](embeddings/package-lock.json). Keep this identity consistent between indexing and queries.

## Tested layout

Use Node 24.24.0 and a private staging directory. Build at repository root with `npm ci` and `npm run build`. Copy the built dist directory, root package metadata and licenses into the staged app root. Copy mcp-read-only.mjs and the embeddings folder from this directory into the same root. Install the locked embedding dependencies with `npm ci --prefix embeddings` from the staged app directory if not already supplied by the stock installation. Prepare all dependencies and weights before going offline.

| Relative path under the user's home | Purpose |
| --- | --- |
| `.local/opt/zoteus` | Link to the stock app. Both installations use the same stock version. |
| `.local/opt/zoteus-1.26.2-p0` | Staged app root with dist, node/bin/node, node_modules, mcp-read-only.mjs and embeddings |
| `.local/opt/zoteus-1.26.2-p0/embeddings/models/onnx-community/Qwen3-Embedding-0.6B-ONNX` | Preloaded local model assets, including tokenizer and quantized weights |
| `.local/share/zoteus` | Existing local application state and ordinary search index |
| `.local/share/zoteus-evidence/pilot-24-p0/evidence.sqlite` | Sealed schema 2 evidence snapshot restricted to the chosen attachments |
| `Zotero` | Local Zotero data directory with stored attachments |

If sharing dependencies, point symlinks at the **resolved** stock directory. Node's permission checks can reject intermediate paths outside the allowed roots. The launcher allows native add-ons and workers for ONNX. Use an OS sandbox where stronger isolation is required.

Prepare the snapshot using the [offline build](../README.md#offline-build) in a separate working directory. Use the same environment and the Node preload `--import "$APP/embeddings/qwen-cpu/profile.mjs"` for the embedding step with `ZOTEUS_TRANSFORMERS_PATH="$APP/embeddings/qwen-cpu"`. Restrict the final database to owner read access. The launcher checks the local Zotero API on loopback port 23119. It does not start a desktop, create a library, register clients or acquire papers.

Verify the application and snapshot together on a test copy before changing an existing stdio command. The pilot exposed 26 read-only tools including the two evidence tools. Roll back by restoring the previous executable and its matching snapshot together. A new stdio process picks up the change. No registered client settings, user documents, indexes or model weights are distributed here.
