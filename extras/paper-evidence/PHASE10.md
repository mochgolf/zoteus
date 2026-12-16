# I research build

This is an isolated experiment. Keep the frozen H checkout, database, and runtime together.
Build a separate evidence database with the I parser and run it with the matching I runtime.
Pin the file digest and the source PDF hashes before issuing reads. Reissue locate requests
on a snapshot change. A corrected caption may change a table ID. No live migration is required.

## Evidence identity

A PDF caption may start with a label on its own line. Preserve the line break until the
native label can be associated with the title in the layout and keep the geometric checks.
A duplicate warning remains meaningful even if both instances have valid captions.

A clear, page-initial appendix heading in the layout and native PDF, with repeated ordered
numbering and separate aligned captions, can identify two physical series. Keep the duplicate
flag. The optional `numbering` field carries `section` (main or appendix) and the 1-based
physical `appendixPage`. Check that the row lies on the stated side. An explicit number match
still needs disambiguation. For a descriptive match retain the attachment, physical page,
caption and geometry through verification. A bare label cannot establish which object to cite.

## Search and review

An unresolved preference among close peers on the admitted object's page blocks automatic
selection. That same conflict preserves the initial candidate order and scores for inspection.
This leaves other reranking paths and the original client budget intact.

The optional research client in `runtime/compare-read.mjs` exports
`compareRead(result, request)`. Supply a single-question raw MCP locate response and its
original request with `view` set to `locate`. Use the original item and kind filters whenever
known. The client checks the ordered IDs and filters, skips warned and magnitude-only rows,
and retains the established choices from the first five. One spare slot can include a close
same-page peer under a different label, up to three objects in total. An undefined plan means
there is no selection. Send a returned plan to get_evidence in the same snapshot. Only the
verified response can supply citations. Check truncation, scope and any remaining gaps.

After deciding to end retrieval, a caller can use `answerFromEvidence(result, options, complete)`
in `runtime/final-evidence.mjs`. Use the same question, snapshot, query index and scope as for
`finalTurn`. An empty binding set returns `gap` and skips the callback. Otherwise the callback
receives a turn and should return the raw reply for this one turn. Validation distinguishes
`answered`, `refused` and `invalid_output` and preserves the reply. Keep all outcomes in
the evaluation denominator. This adapter does not start a model or register a tool.
