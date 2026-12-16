# Local PDF evidence for Zoteus

This optional, read-only stdio extension links passages, displayed equations, tables and figures to an allowlist of personal Zotero attachments. It uses a separate SQLite snapshot. Ordinary semantic search and index commands keep their existing behavior. Docling, MinerU and image embeddings run offline. The optional high-resolution crop uses the existing local PDF renderer.

Use `zotero_search_evidence` with `q` and optionally `kind` set to `formula`, `table` or `figure`. The default `hybrid` variant combines Docling layout with selected MinerU results. For comparisons, `layout` uses Docling alone and `native` searches original Zotero passages with their existing vectors. Omit `kind` for native passages. The result includes a stable object ID, item and attachment keys, one-based PDF page, top-left bounding box in PDF points where available, a snapshot SHA-256, and a Zotero link.

Results preserve distinct pages. For each hit, `samePage` contains up to three additional objects of its type in query order. Supplying `itemKey` limits retrieval to that one parent. Leave it unset for discovery. For a known formula, table or figure, include the number in the question. The `references` field reports passages mentioning it, including the physical page and paragraph box. The first reference accompanies a search result. Reading the object exposes up to six. Explicit and inferred (context) matches are labeled. Ambiguous or missing labels have no links. An introductory paragraph may influence ranking without being called a reference.

The default `policy` is `balanced`. `strict` trades coverage for fewer weak matches. `explore` bypasses abstention for manual inspection. The decision is made for the query as a whole. It does not certify any of the answers. A missing value, unsupported quotation, conflicting reference number or weak similarity may yield `insufficient_evidence`. The decision `no_verified_sources` means the requested scope has no readable, verified attachments. The counts in `excluded` distinguish missing files, changed digests and unavailable paths. Empty results are inconclusive.

Pass the ID to `zotero_get_evidence`. This returns the stored object and, by default, a PNG crop up to 3 MiB. Native passages have no crop. Set `inline` to false for text only. Repeat `q` to rank neighboring objects with the same hybrid search or omit it for document order. The `samePage` list contains at most twelve other same-kind IDs on that page. Follow one if the first match is a nearby equation. Respect the untrusted library-content marker. Verify expressions, units, merged cells and captions against the original before citing them.

## Read-only pilot features

The same tool names work on a sealed schema 2 snapshot. Keep the test launcher separate from any installed service.

- With a known item, send a number such as `图三`, `Fig. 3`, `Table III` or `Eq. (24)` as the entire query. A single matching object can bypass embedding. Inspect `route`, the actual label and `parseStatus`. A `citationWarning` signals a possible attribution problem, such as competing captions or missing identifiers. Check the original page before using that ID. Strict search withholds those hits. This heuristic can flag a correctly paired image on a busy page and can miss a displaced caption.
- `required` accepts up to twelve mandatory literal terms. The same object's extracted fields must contain all of them. Citing a number requires checking its row, column and sign. The optional `cell` field is supported on both evidence tools. A match requires one uniquely located scalar, with compatible units from the cell or header. For example, the request below tests a hypothetical table. Exact row and column labels must be provided in the language of that table.

```json
{
  "itemKey": "EXAMPLE1",
  "kind": "table",
  "q": "Table III",
  "cell": {
    "row": ["Light", "B"],
    "column": ["Rise (s)", "θ"],
    "value": "400 ms"
  }
}
```

- Unsigned magnitude lookup may find a decrease. Inspect `numericWarning`. Supported conversions cover a small set of time, length and frequency units. Preserve `%` and use a signed value when appropriate. `verification.status` can be `unverified`, `insufficient` or `constraints_matched`. These fields describe checks on extracted text. Review the source for semantic entailment, formula equivalence and parser errors. A caller must explicitly pass hard conditions.
- In `zotero_get_evidence`, `quality: "high"` re-renders the verified PDF at up to 432 dpi and 3508 pixels on the long edge. Use `region: [0, 0, 1, 0.5]` for the upper half of the object. Coordinates are fractional, in left, top, right, bottom order. A region also requests re-rendering. `inline: false` suppresses images. Omit quality and region for the original preview. A 3 MiB inline limit applies.
- Set `context: true` or supply `q` to request up to four candidate supporting passages with their own IDs and page spans. The links represent inferred context, including possible metric definitions and evaluation conditions. Set `context: false` for a smaller response.
- For a matching local attachment with native Zotero text, `zotero_get_fulltext` runs BM25 and vector retrieval independently across that attachment and fuses ranks. Check `retrieval`, `pageStatus` and `lastPage` per passage. `pageApprox` is an estimate. A page span can be exact even if the extracted statement is wrong. Missing native data and incompatible snapshots use regular full-text behavior. Per-passage scores from the two paths use different scales.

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

This small-collection prototype combines a SQLite FTS5 rank bonus, exact cosine scans over the original and object-focused text, reference numbers, symbols and token coverage. The focused embedding includes numbered mentions and nearby introductions. Heuristic abstention uses the best candidate, its separation from another page and literal support. Scores are uncalibrated. The operating points were developed for a local Qwen3 embedding profile. Revalidate before changing the model, corpus or precision. It keeps one hit per attachment and starting page. Native text may span two pages. The caption, nearby text and PDF text labels are searchable. Pixel search requires the optional offline adapter described below. Inline mathematics, scanned pages and OCR-heavy documents are outside the current design. The routing policy sends detected formula and table pages to Basic, and suspect split figures or caption mismatches to Flash. A more populated grid is a heuristic, not a validation of its contents. Do not extrapolate the throughput or accuracy of a small pilot to a large corpus.


## Local evaluation

Use the same frozen set of attachments and structural objects in each arm. Run the legacy reader only on its original schema. For offline evaluation outside Zotero, stage separate PDFs under a temporary storage tree, build only `layout hybrid`, and pass `--fixture` to enrichment. This deliberately suppresses Zotero deep links in schema 2. Do not mount this fixture as a personal library. Keep question definitions separate from retrieval. Capture the first returned object per distinct page and its three alternative IDs. Check object content, original crops and source identity before scoring.

`evaluate.py GOLD RUN... --out DIR` takes JSON dictionaries indexed by question ID. Judgments use `kind`, `group`, `answer` and, for positives, `a` (attachment), `p` (page), `oid` (target object or null) and `usable` (an independently checked extraction). Runs use `seconds` and a list `hits` with fields `a`, `p`, `id` and optional `peers` (IDs). The scorer preserves unextractable positives in the denominator and counts any nonempty response on an unanswerable question as a false positive. Page, located object, usable object and expanded results are reported separately. Per-question CSV uses zero for a miss. The summary contains counts.

Run `python test_evidence.py` from this directory in the PDF utility environment. Run `vitest run tests/features/paper-evidence.test.ts` at the repository root on a Node version with SQLite support.

## Optional offline image experiment

Use a private working directory with `private/vision.json` containing rows of the form `[id, group, query, annotation]`. The fourth field is reserved for evaluation. The encoders ignore it. Keep IDs unique. Use the snapshot's offline local text embedding profile and a CPU-only PyTorch environment. Set GPU visibility variables and offline flags as above. Preload the [SigLIP 2 Base checkpoint](https://huggingface.co/google/siglip2-base-patch16-224/tree/75de2d55ec2d0b4efc50b3e9ad70dba96a7b2fa2) locally. The tested processor and model used Transformers 5.27.1 and PyTorch 2.15.0+cpu.

```bash
node "$E/vision_queries.mjs" > private/text.jsonl
"$VISION_PYTHON" "$E/vision_benchmark.py" "$SNAPSHOT" "$SIGLIP_DIR" private/ranks.json
```

Use an absolute path for `E` and include any local embedding profile preload in the Node command. If the profile lives in a separate build, pass its root as the optional argument to `vision_queries.mjs`. Use a separate output directory for each run. The image script opens SQLite read-only. All indexed hybrid figures enter each ranking. A uses the object's text vector, B takes the maximum of that score and the reference-enriched score, C compares the query to the image, and D combines B and C using reciprocal ranks with offset 60. Each `order` row contains zero-based indices into `corpus`. Report rank recall separately from score-based rejection. The output includes model timings and rankings, with no change to the online snapshot.

## Optional grounded snapshot and adaptive reads

Keep the original sealed schema 2 snapshot and build a second snapshot in a fresh private directory. Use the manifest, PDF environment, local embedding profile and Docling files from the first build. This example assumes the CPU and offline settings in the build instructions above.

```bash
"$PDF_PYTHON" "$E/ground.py" "$MANIFEST" "$WORK" "$SNAPSHOT" "$DERIVED"
node "$E/embed.mjs" "$DERIVED"
"$PDF_PYTHON" "$E/seal.py" "$MANIFEST" "$DERIVED"
chmod 400 "$DERIVED"
```

The derivative resolves table titles across each page. It reserves single choices before scoring alternatives and can use a separate, top-aligned title on either side of a table. Competing claims remain ambiguous. Table search text excludes other tables and their titles on the page. Explicit mentions, the first heading and summaries of marked comparison columns provide retrieval context only. Literal checks use the requested object.

The figure pass can group adjacent panels or restore distinct layout crops when a merged figure crosses a recognized caption. A displaced caption gets a fresh ID and fresh search fields. Keep citations bound to a snapshot. The `geometry` field records the pairing decision. A confident match can still miss an embedded caption or a missing subpanel.

For equations, `box` remains the full display in top-left PDF points and the coordinate basis for a relative region. Optional `bodyBox` and `numberBox` locate the expression and detached right-hand number. Both require a matching native number and a clear rendered gap. Preserve the full image to verify the number. Rebuild the derivative to obtain these fields and the revised table assignments. Equations without an introduction or a reference can use the nearest unambiguous introductory or definition sentence in the same column as a search anchor. The extra text stays out of the object, literal checks and citation payload.

Use `zotero_search_evidence` for discovery. For a citation, pass the returned ID, original `q`, and any `required` or `cell` constraints to `zotero_get_evidence` with `forCitation: true`. A blocked read returns `decision: "withheld"` and a reason, without the crop or ID. The gate checks numbering, explicit conditions and detected attribution problems. It cannot certify semantic relevance or the correctness of a claim. Do not cite the earlier search snippet when the read is blocked. Preserve the source PDF for manual checks.

Set `quality: "auto"` and put the fact question in `detailQuery`. The renderer uses the preview for simple reads and can request detail for small objects, complex tables, legends and fine print. Automatic context selection uses cues for definitions and evaluation conditions. Explicit `context`, `quality: "high"` and `region` remain available. An unreadable preview, a merged figure and an incomplete panel may need a full-page read.

### Local CPU adapters

Both modules are optional. Place the chosen files from `runtime/` next to the launcher's `dist/` directory. Their sibling `embeddings/` must resolve the local Transformers.js and ONNX Runtime Node dependencies. Set `ZOTEUS_EVIDENCE_DB` to the sealed derivative. Use a local, read-only Node stdio process with `CUDA_VISIBLE_DEVICES=`, `HIP_VISIBLE_DEVICES=`, `HF_HUB_OFFLINE=1` and the CPU settings above. Pass absolute paths through the launcher. Allow read access to the selected assets and use Node's `--import` for each selected adapter. Their first eligible query includes model startup.

- For text reranking set `ZOTEUS_RERANK_MODEL` to a private directory containing `tokenizer.json`, `tokenizer_config.json` and `model_int8.onnx` from the [pinned BGE reranker export](https://huggingface.co/onnx-community/bge-reranker-v2-m3-ONNX/tree/6f5ff65298512715a1e669753bc754d2bc8f367b). Preload `rerank-adapter.mjs`. Legacy descriptive hybrid figure searches in auto mode rescore up to five candidates before deduplication by page. `rerank: false` skips that stage. Known identifiers and explicit constraints follow dedicated paths.
- Compact review compares nearby candidates for descriptive queries, including formulas. A clear match in one paper can skip review. The first six usable objects identify the papers that share the comparison budget. Attribution warnings consume no slots in this expanded review. The limit is 12 when a paper is specified or a hit has already passed admission. A weak search across papers can still compare up to 48, since the relative scores depend on the comparison set.
- In `view: "evidence"`, automatic reading requires the admitted object to lead the pointer list. A disagreement across IDs or a close, disputed alternative on the same page can produce `competing_objects`. Review the candidates and check the original page before selecting an ID.
- For descriptive queries with required terms, `topicRank` reports the position before literal filtering. A `topic_conflict` means the filtered leader trails a strong initial topic match by more than the close-alternative margin. The tool leaves pointers available for inspection and withholds automatic reading. In batches, check each query's `matches` for its rank and warning. An explicit read by ID still enforces literal checks. A literal match alone cannot establish relevance.
- Batch reads share the text budget after deducting small requests. Images and objects retain request order. Check `truncated`, `omittedRows` and `supportOmitted` before using a table value.
- For appearance search use the same CPU SigLIP 2 model as the offline experiment. The export also needs ONNX in the CPU environment. Create an empty model output directory and use a new image-index path.

```bash
"$VISION_PYTHON" "$E/visual_export.py" "$SIGLIP_DIR" "$ZOTEUS_VISUAL_MODEL"
cp "$SIGLIP_DIR/tokenizer.json" "$SIGLIP_DIR/tokenizer_config.json" "$ZOTEUS_VISUAL_MODEL/"
"$VISION_PYTHON" "$E/visual_index.py" "$DERIVED" "$SIGLIP_DIR" "$ZOTEUS_VISUAL_INDEX"
chmod 400 "$ZOTEUS_VISUAL_INDEX"
```

Export both visual variables and preload `visual-adapter.mjs`. The adapter checks tokenizer output and text vectors against saved examples. It checks the vision model fingerprint and joins image scores by object ID and document digest. Use `kind: "figure"` with `intent: "appearance"` for visual descriptions, `intent: "text"` for subject queries, or `intent: "auto"` to use color and shape cues. Image ranking scans the pilot image vectors. Test the false positive rate on unsupported questions before changing scope.

The extensions remain local to the chosen launcher. Run `test_ground.py` and `test_evidence.py` in the PDF environment and the TypeScript evidence tests at the repository root. Exclude all private assets from version control.

## Phase 3 pilot

Keep both the grounded snapshot and its launcher intact. The optional third stage uses original PDF text coordinates and a new database. Run the following in the same private CPU environment as the preceding build. Use fresh destinations. Use the same embedding profile and CPU-only preloads when embedding.

```bash
"$PDF_PYTHON" "$E/panels.py" "$MANIFEST" "$DERIVED" "$PANEL_DB"
node "$E/embed.mjs" "$PANEL_DB"
"$PDF_PYTHON" "$E/seal.py" "$MANIFEST" "$PANEL_DB"
chmod 400 "$PANEL_DB"
"$VISION_PYTHON" "$E/visual_index.py" "$PANEL_DB" "$SIGLIP_DIR" "$PANEL_PICTURES"
chmod 400 "$PANEL_PICTURES"
```

Point only the pilot launcher at the new evidence and image databases. The last two commands are needed for the optional visual adapter. Source PDFs are opened for reading. Crops split at a corroborating interior caption and figures assembled from separate components receive new IDs. An unresolved crossing produces a warning that prevents citation reads. Retain the snapshot associated with each saved citation.

- **Parent and panel.** A search hit can expose a `panels` list. Read the parent first. A subsequent read with `panel: "b"` uses a named crop, returns the parent ID, and identifies its fractional region. A panel and a manual region cannot be supplied together. In `detail.parts`, `basis: "layout"` uses the layout box and marker, while `caption_midpoints` estimates the split between adjacent labels. Parent attribution and conditions apply to the full object. Visually confirm claims about a specific panel. Scanned pages and irregular composite figures can still lack reliable regions.
- **Literal requirements.** Repeat the same question and explicit conditions on read. The English and Chinese literal parser recognizes short positive clauses such as `must contain`, a trailing `including`, and `必须包含`. Check `inferredRequired`. It merges recognized terms with `required`, up to twelve distinct terms. If the meaning is essential, use `required` explicitly or `cell` for row, column, sign and unit. The parser cannot establish exclusions, disjunctions, paraphrases or facts visible only in pixels. A search and a later read are independent requests. Passing just the ID loses the query conditions.
- **One alternative.** For an open descriptive search use `limit: 1` with `reviewAlternative: true`. A close competitor or an attribution warning may produce one separate `alternative` of the same kind from the same attachment. The main result and its direct rank are unchanged. This path skips explicit object addresses, hard constraints and visual searches. Inspect each ID in a separate read with `forCitation: true` and `quality: "auto"`. Cite only the one that supports the answer. Do not combine values or IDs across objects. The caller decides whether to perform this extra read. It adds latency and can distract a model when the primary match was already correct.

Use `test_panels.py` in the PDF environment for the synthetic page geometry tests and `tests/features/evidence-constraints.test.ts` for the literal parser and panel bounds. The pilot does not change installed client configuration.
