# Verified evidence in a final turn

This pilot runs against a pinned [phase 4 snapshot](PHASE4.md). Build in a separate output directory and keep the installed launcher and database intact. No additional MCP tools are registered. The optional client helpers are local ES modules and do not make model calls.

## Read an object

The compact caption of a figure includes extracted panel text by default. Each panel entry has a one-based index and, when available, a name and a box in the PDF page coordinate system. A name alone says nothing about left, middle or right. The parent caption and each serialized panel entry consume the existing text budget. Panel entries are atomic. A partial result reports omittedPanels and truncated. A named request gives the chosen panel priority. To read just the extracted text for panel b, use the existing get tool.

~~~json
{"id":"0123456789abcdef0123456789abcdef","panel":"b","fields":["panelCaptions"]}
~~~

Use fields containing caption for the parent caption as well. Include image to request the corresponding crop. Request the full parent without a panel or region when inspecting the layout. Legacy held IDs still skip the entire object. Only use them after confirming the actual contents, snapshot and scope at the client.

A literal check records the matched field and its location. Captions may contain separate labelled clauses. Caption offsets use zero-based, end-exclusive JavaScript string positions. Table positions are one-based source coordinates. A cell check records the path through the selected value and its row and column labels. Phrases from distinct panels cannot satisfy a single request. Explicitly named targets require a unique indexed panel. Multi-question search shares the projected object for equivalent IDs and reports each question's verification separately. Field selection is shared across the batch. Use distinct requests for different fields or table slices.

A condition may match an indexed object while its supporting text is absent from the projection. Check displayed and supportOmitted, including for column selection and truncation. The static client withholds citation rights in that case. Inferred notes, neighbouring paragraphs and image pixels cannot satisfy literal checks. Shared physical caption boxes on separate same-page tables cause a shared_caption warning. This guard uses matching rectangles in the same variant and attachment and excludes a known common parent. It does not resolve the correct table label.

## Reuse a verified compact read

[The incremental reader](runtime/incremental-read.mjs) takes a function that calls the existing get tool and returns its full MCP result. Create it for one research session. Supply the SHA-256 of the trusted, immutable index as snapshot. Reopen the session if the source collection changes. Explicit reread always calls the server. A cache hit makes no new filesystem check. Keep the original object ID, conditions, quality, panel and grid selection in the request.

~~~js
import { incrementalReader } from './runtime/incremental-read.mjs';

const read = incrementalReader(getEvidence);
const request = { id, q, rows: [2], columns: [1, 2], fields: ['content'] };
await read(snapshot, request);
const result = await read(snapshot, { ...request, fields: ['content', 'headers', 'units'] });
~~~

One compact ID per request is supported. A compatible extension reuses complete fields and obtains the missing ones. A narrower selection, a changed scope, a truncated response or a cell check requiring a complete view can require another read. This helper does not accept a manual held list. It will never turn an ID alone into a source.

## Assemble a tool-free answer

[The final adapter](runtime/final-evidence.mjs) accepts a successful compact result at the end of research. Use the raw structured result and ordered MCP image blocks before client image normalization. The older finalEvidence function retains full IDs. The stricter finalTurn function requires verified display metadata and per-image SHA-256. Pick a zero-based queryIndex for multi-question search. A bare held ID is reported as unavailable. Provide the original question and any explicit conditions. Pass scope from the search if the final result is a separate read.

~~~js
import { finalTurn } from './runtime/final-evidence.mjs';

const turn = finalTurn(result, { question, snapshot, scope });
const message = await turn.userMessage(createUserMessage, attachments);
const bindings = turn.bindings;
const checked = turn.expand(rawAnswer);
~~~

The DSH integration uses its installed user message factory and attachment service. The caller supplies a single user message without tools. Save that message, the table of bindings, the image order and the unmodified raw answer locally. Retain the original MCP image hashes separately from any normalized bytes. Never put the binding table or the evaluation key into the message. An alias belongs to a single turn. Expansion accepts NONE or a single object with id, numeric page and scalar value. Reject invalid output before scoring. Successful expansion checks membership and physical page only. It cannot establish which experiment or panel a model intended, or prove that the claimed value follows from the evidence.

Use the [adapter tests](runtime/test-final-evidence.mjs) with Node's built-in test runner. Keep the retrieval and generation results separate. Reverting the pilot runtime and disabling the optional client helpers requires no index migration.
