# Local PDF evidence for Zoteus

This optional, read-only stdio extension links passages, displayed equations, tables and figures to an allowlist of personal Zotero attachments. It uses a separate SQLite snapshot. Ordinary semantic search and index commands keep their existing behavior. The MCP server never launches a PDF parser.

Use `zotero_search_evidence` with `q` and optionally `kind` set to `formula`, `table` or `figure`. The default `hybrid` variant combines Docling layout with selected MinerU results. For comparisons, `layout` uses Docling alone and `native` searches original Zotero passages with their existing vectors. Omit `kind` for native passages. The result includes a stable object ID, item and attachment keys, one-based PDF page, top-left bounding box in PDF points where available, a snapshot SHA-256, and a Zotero link.

Results preserve distinct pages. For each hit, `samePage` contains up to three additional objects of its type in query order. Supplying `itemKey` limits retrieval to that one parent. Leave it unset for discovery. For a known formula, table or figure, include the number in the question. The `references` field reports passages mentioning it, including the physical page and paragraph box. The first reference accompanies a search result. Reading the object exposes up to six. Explicit and inferred (context) matches are labeled. Ambiguous or missing labels have no links. An introductory paragraph may influence ranking without being called a reference.

The default `policy` is `balanced`. `strict` trades coverage for fewer weak matches. `explore` bypasses abstention for manual inspection. The decision is made for the query as a whole. It does not certify any of the answers. A missing value, unsupported quotation, conflicting reference number or weak similarity may yield `insufficient_evidence`. The decision `no_verified_sources` means the requested scope has no readable, verified attachments. The counts in `excluded` distinguish missing files, changed digests and unavailable paths. Empty results are inconclusive.

Pass the ID to `zotero_get_evidence`. This returns the stored object and, by default, a PNG crop up to 3 MiB. Native passages have no crop. Set `inline` to false for text only. Repeat `q` to rank neighboring objects with the same hybrid search or omit it for document order. The `samePage` list contains at most twelve other same-kind IDs on that page. Follow one if the first match is a nearby equation. Respect the untrusted library-content marker. Verify expressions, units, merged cells and captions against the original before citing them.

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
"$PDF_PYTHON" "$E/enrich.py" "$MANIFEST" "$WORK" "$SNAPSHOT"
node "$E/embed.mjs" "$SNAPSHOT"
"$PDF_PYTHON" "$E/seal.py" "$MANIFEST" "$SNAPSHOT"
```

Set `DOCLING_RS_CACHE_DIR` to the preloaded Docling model directory and `MINERU_HOME` to a private MinerU home. MinerU needs writable lock files and derived-model cache space. Set both shard index and shard count as trailing arguments to refine.py or embed.mjs to partition work across isolated CPU workers. Complete every shard before continuing. Review the license terms for each separately installed parser and model before redistribution.

Enable the sealed file through the operator-owned `ZOTEUS_EVIDENCE_DB` variable in a read-only local stdio launcher. Give that process file read permission only on the snapshot. Omit the variable to disable the extension. The extension is absent from the HTTP entry point. Schema 2 requires the offline enrichment step. It also accepts a private staging copy of a version-one snapshot with its original manifest and layout files. Never enrich a live database. Keep the old launcher and snapshot together for rollback.

Both search and read check files under `ZOTERO_DATA_DIR/storage/<attachment>/<name>.pdf`. A changed signature (device, inode, size, modification time, change time or expected hash) triggers a fresh SHA-256 comparison. A failed check suppresses cached content. These checks cover the stored file, not a metadata-only trash operation, access revocation or racing writes. Rebuild when library membership changes. Secure the offline snapshots and retire obsolete copies separately. Linked PDFs and symlinked storage are unsupported.

## Retrieval limits

This small-collection prototype combines a SQLite FTS5 rank bonus, exact cosine scans over the original and object-focused text, reference numbers, symbols and token coverage. The focused embedding includes numbered mentions and nearby introductions. Heuristic abstention uses the best candidate, its separation from another page and literal support. Scores are uncalibrated. The operating points were developed for a local Qwen3 embedding profile. Revalidate before changing the model, corpus or precision. It keeps one hit per attachment and starting page. Native text may span two pages. The caption, nearby text and PDF text labels are searchable. There is no image embedding. Inline mathematics, scanned pages and OCR-heavy documents are outside the current design. The routing policy sends detected formula and table pages to Basic, and suspect split figures or caption mismatches to Flash. A more populated grid is a heuristic, not a validation of its contents. Do not extrapolate the throughput or accuracy of a small pilot to a large corpus.


## Local evaluation

Use the same frozen set of attachments and structural objects in each arm. Run the legacy reader only on its original schema. For offline evaluation outside Zotero, stage separate PDFs under a temporary storage tree, build only `layout hybrid`, and pass `--fixture` to enrichment. This deliberately suppresses Zotero deep links in schema 2. Do not mount this fixture as a personal library. Keep question definitions separate from retrieval. Capture the first returned object per distinct page and its three alternative IDs. Check object content, original crops and source identity before scoring.

`evaluate.py GOLD RUN... --out DIR` takes JSON dictionaries indexed by question ID. Judgments use `kind`, `group`, `answer` and, for positives, `a` (attachment), `p` (page), `oid` (target object or null) and `usable` (an independently checked extraction). Runs use `seconds` and a list `hits` with fields `a`, `p`, `id` and optional `peers` (IDs). The scorer preserves unextractable positives in the denominator and counts any nonempty response on an unanswerable question as a false positive. Page, located object, usable object and expanded results are reported separately. Per-question CSV uses zero for a miss. The summary contains counts.

Run `python test_evidence.py` from this directory in the PDF utility environment. Run `vitest run tests/features/paper-evidence.test.ts` at the repository root on a Node version with SQLite support.
