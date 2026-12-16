# K on Linux with local read-only stdio

Use the [K launcher](zoteus-k-stdio.sh) with a private installation and the [K evidence contract](../extras/paper-evidence/PHASE14.md). K keeps the existing stock CLI for index management, help and version reporting. Only stdio selects the K application. The reported package version remains 1.26.2.

## Prepare the application

Follow the [CPU runtime guide](../extras/paper-evidence/runtime/README.md) for the Node 24 runtime, dependencies, read-only preload and query embedding profile. Use the current branch for the TypeScript build. Keep the stock installation at the resolved target of ~/.local/opt/zoteus. The application root for K is ~/.local/opt/zoteus-1.26.2-k.

- Install dist, package.json, licenses, node/bin/node, node_modules, embeddings and mcp-read-only.mjs as in the CPU runtime guide. Add rerank-adapter.mjs and visual-adapter.mjs from extras/paper-evidence/runtime to the application root.
- Under models/rank install model_int8.onnx and both tokenizer JSON files. Under models/vision install text.onnx, the matching tokenizer files and check.json. Use the same models and fingerprints as the [offline build](../extras/paper-evidence/README.md). Keep weights and personal data outside Git.
- Follow the [PDF bridge setup](../extras/paper-evidence/PHASE4.md#optional-local-pdf-bridge). Initialize the pinned third_party/pdf-mcp submodule. Under the application root retain third_party/pdf-mcp/src, its license, extras/paper-evidence/pdf_bridge.py and extras/paper-evidence/runtime/pdf-bridge.sh. Put the isolated Python environment in env and create the relative symlink bridge pointing to extras/paper-evidence/runtime/pdf-bridge.sh. The launcher permits a child process for this offline helper. It requires Bubblewrap and a system Python under /usr.

## Select and verify the evidence snapshot

Create a private directory ~/.local/share/zoteus-evidence/pilot-24-k. Install the sealed evidence.sqlite and its matching pictures.sqlite with owner-only read permissions. Compare the complete attachment allowlist and PDF digests with the intended library before switching. Keep the prior application, snapshot and launcher together for rollback.

Test the new launcher against a copy of the local state first. Verify the read-only tool list, the local API, search and lookup by equation number. Check the visual model fingerprint and exercise PDF metadata retrieval. Replace the stdio executable atomically after those checks. New processes pick up the new executable. Existing sessions keep their loaded reader until reconnected. Reissue evidence searches after a snapshot change.
