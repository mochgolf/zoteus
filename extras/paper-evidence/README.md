# Local PDF evidence for Zoteus

This optional, read-only stdio extension links passages, displayed equations, tables and figures to an allowlist of personal Zotero attachments. It uses a separate SQLite snapshot. Ordinary semantic search and index commands keep their existing behavior. The MCP server never launches a PDF parser.

Use `zotero_search_evidence` with `q` and optionally `kind` set to `formula`, `table` or `figure`. The default `hybrid` variant combines Docling layout with selected MinerU results. For comparisons, `layout` uses Docling alone and `native` searches original Zotero passages with their existing vectors. Omit `kind` for native passages. The result includes a stable object ID, item and attachment keys, one-based PDF page, top-left bounding box in PDF points where available, a snapshot SHA-256, and a Zotero link.

Pass the ID to `zotero_get_evidence`. This returns the stored object and, by default, a PNG crop up to 3 MiB. Native passages have no crop. Set `inline` to false for text only. The `samePage` list contains at most twelve other same-kind IDs on that page. Follow one if the first match is a nearby equation. Respect the untrusted library-content marker. Verify expressions, units, merged cells and captions against the original before citing them.

## Offline build

This is a source-tree workflow for small collections. Use fresh, private working directories outside the repository and keep the inputs and model weights read-only. Use Python 3.12 with isolated environments for each stage. The tested packages were docling-rs 2.100.1, MinerU 4.4.6 with local ONNX weights, and PyMuPDF 1.27.2.3 with beautifulsoup4 4.15.0 for routing and conversion. The SQLite and embedding stages ran on Node 24. Build the TypeScript sources with `npm ci` and `npm run build`. No PDF, checkpoint, derived image, database, machine profile or private manifest belongs in this repository.

Prepare a JSON array with one entry per attachment. Each entry needs `key` (parent item key), `attachment` (attachment key), `copy` (absolute path of a stored PDF), `sha256` and `pages`. This version assumes a single indexed stored PDF per item, digital text with page breaks in the adjacent `.zotero-ft-cache`, and a consistent SQLite backup of an already embedded local index. It checks the exact passage text and refuses missing or mismatched vectors. The manifest defines the entire scope. A new manifest, changed parser configuration or upgraded model needs a fresh build directory. Avoid updating a live snapshot.

The following shell sequence assumes a CPU-only process sandbox with no GPU devices or external network. Provide the paths through the variables below. Prepopulate the parsers' caches and configure the same offline local embedding provider, model, precision, pooling and query prefix settings as the source index. If the embedding profile uses a Node preload, also pass that preload to the Node command.

```bash
set -eu
umask 077
E=extras/paper-evidence
export HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 MINERU_MODEL_SOURCE=local
export CUDA_VISIBLE_DEVICES='' HIP_VISIBLE_DEVICES='' ROCR_VISIBLE_DEVICES='' NVIDIA_VISIBLE_DEVICES=void
export DOCLING_DEVICE=cpu MINERU_MODEL_ONNX_DEVICE=cpu MINERU_MODEL_SMALL_BACKEND=onnx
export ZOTEUS_EMBEDDINGS=local ZOTEUS_LOCAL=on ZOTEUS_READ_ONLY=true
"$RS_PYTHON" "$E/layout.py" "$MANIFEST" "$WORK"
"$PDF_PYTHON" "$E/route.py" "$MANIFEST" "$WORK"
"$MINERU_PYTHON" "$E/refine.py" "$MANIFEST" "$WORK" basic
"$MINERU_PYTHON" "$E/refine.py" "$MANIFEST" "$WORK" flash
"$PDF_PYTHON" "$E/build.py" "$MANIFEST" "$WORK" "$INDEX_BACKUP" "$SNAPSHOT" native layout hybrid
node "$E/embed.mjs" "$SNAPSHOT"
"$PDF_PYTHON" "$E/seal.py" "$MANIFEST" "$SNAPSHOT"
```

Set `DOCLING_RS_CACHE_DIR` to the preloaded Docling model directory and `MINERU_HOME` to a private MinerU home. MinerU needs writable lock files and derived-model cache space. Set both shard index and shard count as trailing arguments to refine.py or embed.mjs to partition work across isolated CPU workers. Complete every shard before continuing. Review the license terms for each separately installed parser and model before redistribution.

Enable the sealed file through the operator-owned `ZOTEUS_EVIDENCE_DB` variable in a read-only local stdio launcher. Give that process file read permission only on the snapshot. Omit the variable to disable the extension. The extension is absent from the HTTP entry point. Snapshot membership and attachment digests are fixed at build time. Rebuild from a new allowlist and remove obsolete snapshots when access or originals change. Removing a paper from Zotero does not remove its cached text or images.

## Retrieval limits

This prototype uses SQLite FTS5 and an exact scan of normalized local text embeddings with reciprocal rank fusion. It keeps one hit per attachment and starting page. Native text may span two pages. The caption, nearby text and PDF text labels are searchable. There is no image embedding. Inline mathematics, scanned pages and OCR-heavy documents are outside the current design. The routing policy sends detected formula and table pages to Basic, and suspect split figures or caption mismatches to Flash. A more populated grid is a heuristic, not a validation of its contents. Do not extrapolate the throughput or accuracy of a small pilot to a large corpus.
