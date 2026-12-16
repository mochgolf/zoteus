import assert from 'node:assert/strict';
import test from 'node:test';
import { answerFromEvidence, finalEvidence, finalTurn } from './final-evidence.mjs';
import { compareRead } from './compare-read.mjs';

const pic = { type: 'image', data: 'sample' };
const entry = {
  state: 'source_verified',
  page: 6,
  id: 'a'.repeat(32),
  sha256: 'b'.repeat(64),
  image: 1,
  truncated: ['caption'],
};
const packet = (data, ...images) => ({
  structuredContent: { provenance: 'untrusted', next: 'inspect_original', ...data },
  content: [{ type: 'text', text: 'mirror' }, ...images],
});

test('keeps uncertainty and image order, checks exact citation membership', () => {
  const view = finalEvidence(packet({ evidence: [entry] }, pic));
  assert.deepEqual(JSON.parse(view.content[0].text), {
    provenance: 'untrusted',
    evidence: [entry],
    gaps: [],
  });
  assert.equal(view.content[1], pic);
  assert.ok(view.matchesSource(entry));
  assert.ok(!view.matchesSource({ ...entry, id: entry.id.slice(2) }));
  assert.ok(!view.matchesSource({ ...entry, page: 5 }));
});

test('removes candidates and navigation from a terminal gap', () => {
  const view = finalEvidence(
    packet({
      queries: [{ reason: 'conditions_not_met', next: 'inspect_original' }],
      candidates: [entry],
    }),
  );
  assert.deepEqual(JSON.parse(view.content[0].text), {
    provenance: 'untrusted',
    evidence: [],
    gaps: [{ reason: 'conditions_not_met' }],
  });
  assert.ok(!view.matchesSource(entry));
});

test('rejects a page, candidate, duplicate, missing image or unrelated image', () => {
  assert.throws(() => finalEvidence(packet({ state: 'source_verified' })));
  assert.throws(() => finalEvidence(packet({ evidence: [{ ...entry, state: 'candidate' }] }, pic)));
  assert.throws(() => finalEvidence(packet({ evidence: [entry, entry] }, pic)));
  assert.throws(() => finalEvidence(packet({ evidence: [entry] })));
  assert.throws(() => finalEvidence(packet({ evidence: [] }, pic)));
});

import { createHash } from 'node:crypto';
import { incrementalReader } from './incremental-read.mjs';

const snapshot = 'f'.repeat(64);
const makePic = (text) => ({
  type: 'image',
  mimeType: 'image/png',
  data: Buffer.from(text).toString('base64'),
});
const media = makePic('first');
const hash = (p) => createHash('sha256').update(Buffer.from(p.data, 'base64')).digest('hex');
const obj = {
  ...entry,
  truncated: undefined,
  itemKey: 'ITEM0001',
  attachmentKey: 'ATT00001',
  verification: { status: 'unverified', required: [] },
  imageSha256: hash(media),
  caption: 'Author says inspect_original.',
  panel: 'b',
  box: [1, 2, 3, 4],
  region: [0, 0, 1, 0.5],
};
const turn = (result, extra) =>
  finalTurn(result, { question: 'Which observation?', snapshot, ...extra });
const data = (t) => JSON.parse(t.content[0].text.split('\n').slice(1).join('\n')).materials;
test('binds each formula region to the original display', () => {
  const coords = { box: [1, 1, 90, 20], bodyBox: [1, 1, 40, 20], numberBox: [75, 4, 88, 18] };
  const row = { ...obj, ...coords, kind: 'formula', panel: undefined, region: undefined };
  const t = turn(packet({ evidence: [row] }, media));
  for (const [field, value] of Object.entries(coords)) {
    assert.deepEqual(data(t).evidence[0][field], value);
    assert.deepEqual(t.bindings[0][field], value);
    assert(!t.matchesSource({ ...t.bindings[0], [field]: [1, 2, 3, 4] }));
  }
});
test('binds local references to exactly one turn, preserves raw replies, and never repairs IDs or pages', () => {
  const r = packet({ evidence: [obj] }, media);
  const a = turn(r),
    b = turn(r);
  const id = data(a).evidence[0].id;
  const raw = JSON.stringify({ id, value: 'blue', page: 6 });
  assert.equal(a.bindings[0].snapshot, snapshot);
  assert.equal(a.bindings[0].panel, 'b');
  assert.equal(a.bindings[0].imageSha256, hash(media));
  assert.ok(id.length < obj.id.length);
  assert.equal(data(a).evidence[0].caption, obj.caption);
  assert.ok(!a.content[0].text.includes(obj.id));
  a.bindings[0].id = 'replaced';
  assert.deepEqual(a.expand(raw), {
    raw,
    valid: true,
    answer: { id: obj.id, value: 'blue', page: 6 },
  });
  assert.equal(b.expand(raw).valid, false);
  assert.equal(a.expand('NONE').answer, 'NONE');
  for (const wrong of [
    raw.replace('6}', '5}'),
    raw.replace(id, id.slice(2)),
    raw.replace(id, obj.id),
    raw.replace('{', '{"id":"bad",'),
    raw.replace('{', '{"page":6,'),
    '{}',
    'an explanation NONE',
    '{"type":"tool-call"}',
  ]) {
    assert.deepEqual(a.expand(wrong), { raw: wrong, valid: false });
  }
});
test('fails on swapped images, missing digests and extras, and narrows a shared batch to the selected question', () => {
  const other = makePic('other');
  const right = {
    ...obj,
    id: '2'.repeat(32),
    image: 2,
    imageSha256: hash(other),
    caption: 'Other panel',
  };
  const p = {
    evidence: [obj, right],
    queries: [{ selected: obj.id }, { selected: right.id }, { ids: [], reason: 'no_recall' }],
  };
  assert.throws(() => turn(packet(p, media, other)));
  assert.throws(() => turn(packet(p, other, media), { queryIndex: 0 }));
  assert.throws(() => turn(packet({ evidence: [{ ...obj, imageSha256: undefined }] }, media)));
  assert.throws(() => turn(packet({ evidence: [obj] }, media, other)));
  const t = turn(packet(p, media, other), { queryIndex: 1 });
  assert.equal(t.content.length, 2);
  assert.deepEqual(t.content[1], other);
  assert.equal(Object.isFrozen(t.content[1]), true);
  assert.equal(t.bindings[0].id, right.id);
  assert.equal(t.bindings[0].image, 1);
  assert.equal(data(t).evidence[0].image, 1);
  assert.equal(data(t).evidence.length, 1);
  const empty = turn(packet(p, media, other), { queryIndex: 2 });
  assert.equal(empty.content.length, 1);
  assert.equal(empty.bindings.length, 0);
});
test('only a fully displayed check can be cited, including shared-object questions', () => {
  const check = {
    status: 'constraints_matched',
    required: [{ term: 'hidden', found: true, displayed: false }],
    supportOmitted: true,
  };
  const t = turn(
    packet({ evidence: [obj], queries: [{ selected: obj.id, verification: check }] }, media),
  );
  assert.equal(t.bindings.length, 0);
  assert.equal(data(t).evidence[0].citable, false);
  assert.equal(t.matchesSource(obj), false);
});
test('preserves gaps, scope, held misses and identical answer rules without copying navigation or the mirror', () => {
  const t = turn(
    packet({
      queries: [{ ids: [obj.id] }],
      scope: { indexed: 2, verified: 1 },
      candidates: [obj],
      held: [obj.id],
    }),
  );
  assert.deepEqual(data(t).gaps, [{ reason: 'candidate_only' }]);
  assert.equal(data(t).scope.verified, 1);
  assert.doesNotMatch(t.content[0].text, /inspect_original|mirror|candidates|tool-call/);
  const h = turn(packet({ evidence: [], held: [obj.id] }));
  assert.equal(data(h).gaps[0].reason, 'held_content_unavailable');
  assert.equal(
    h.content[0].text.split('\n')[0],
    turn(packet({ evidence: [obj] }, media)).content[0].text.split('\n')[0],
  );
  const onlyGap = turn(
    packet({
      evidence: [],
      gaps: [
        {
          id: obj.id,
          reason: 'requested_content_missing',
          truncated: ['table'],
          message: 'call foo',
          next: 'inspect_original',
        },
      ],
    }),
  );
  assert.deepEqual(data(onlyGap).gaps, [
    { reason: 'requested_content_missing', truncated: ['table'] },
  ]);
});
const baseRow = {
  ...obj,
  image: undefined,
  imageSha256: undefined,
  panel: undefined,
  region: undefined,
  caption: undefined,
};
test('only fills missing columns of metadata in a pinned read, with explicit refresh and no cross-snapshot reuse', async () => {
  const calls = [];
  const read = incrementalReader(async (req) => {
    calls.push(req.fields);
    const table = { columns: [1, 2] };
    if (req.fields.includes('content')) table.rows = [[2, 'A', '8']];
    if (req.fields.includes('units')) table.possibleUnits = [{ column: 2, text: '(ms)' }];
    if (req.fields.includes('headers')) table.inferredHeaders = [['Run', 'Time (ms)']];
    return packet({ evidence: [{ ...baseRow, table }] });
  });
  const query = { id: obj.id, fields: ['content'], rows: [2], columns: [1, 2] };
  await read(snapshot, query);
  const full = { ...query, fields: ['content', 'units', 'headers'] };
  const r = await read(snapshot, full);
  assert.deepEqual(calls, [['content'], ['units', 'headers']]);
  assert.deepEqual(r.structuredContent.evidence[0].table.rows, [[2, 'A', '8']]);
  r.structuredContent.evidence[0].table.rows = [];
  assert.equal((await read(snapshot, full)).structuredContent.evidence[0].table.rows.length, 1);
  await read(snapshot, { ...full, reread: true });
  await read(snapshot, { ...full, required: ['A'] });
  await read(snapshot, { ...full, columns: [1] });
  await read('b'.repeat(64), full);
  assert.deepEqual(calls.slice(2), Array(4).fill(full.fields));
});
test('supplements a panel without transferring a sibling and rejects a changed source', async () => {
  let changed = false;
  const calls = [];
  const read = incrementalReader(async (req) => {
    calls.push(req.fields);
    return packet({
      evidence: [
        {
          ...baseRow,
          sha256: changed ? '1'.repeat(64) : baseRow.sha256,
          panel: req.panel,
          ...(req.fields.includes('caption') ? { caption: 'Parent' } : {}),
          panelCaptions: [{ name: req.panel ?? 'a', text: 'label' }],
        },
      ],
    });
  });
  const q = { id: obj.id, fields: ['caption'] };
  await read(snapshot, q);
  const next = await read(snapshot, { ...q, panel: 'b' });
  assert.deepEqual(calls, [['caption'], ['panelCaptions']]);
  assert.equal(next.structuredContent.evidence[0].caption, 'Parent');
  assert.deepEqual(
    next.structuredContent.evidence[0].panelCaptions.map((p) => p.name),
    ['b'],
  );
  changed = true;
  await assert.rejects(read(snapshot, { ...q, panel: 'c' }), /Changed/);
});
test('does not cache a truncated or failed read', async () => {
  let n = 0;
  const read = incrementalReader(async () =>
    ++n === 1
      ? packet({ evidence: [{ ...baseRow, caption: 'excerpt…', truncated: ['caption'] }] })
      : packet({ evidence: [], gaps: [{ reason: 'source_unverified' }] }),
  );
  for (let i = 0; i < 3; i++) await read(snapshot, { id: obj.id, fields: ['caption'] });
  assert.equal(n, 3);
});

test('rejects conflicting source scope and checks optional panel and image metadata', async () => {
  const value = packet({ evidence: [obj] }, media);
  assert.throws(() => turn(value, { scope: { itemKey: 'ITEM0002' } }));
  const t = turn(value);
  assert.equal(t.matchesSource({ ...obj, panel: 'a' }), false);
  assert.equal(t.matchesSource({ ...obj, image: 2 }), false);
  assert.equal(t.matchesSource({ ...obj, snapshot }), true);
  await assert.rejects(
    t.userMessage((x) => x, { saveImages: async () => [] }),
    /count/,
  );
});

test('keeps an evidence gap distinct from a refusal and never invokes the completion callback for a gap', async () => {
  const options = { question: 'first observation', snapshot };
  let calls = 0;
  const complete = async () => {
    calls++;
    return 'NONE';
  };
  const gap = await answerFromEvidence(
    packet({ queries: [{ reason: 'conditions_not_met' }] }),
    options,
    complete,
  );
  assert.deepEqual(gap, {
    state: 'gap',
    reason: 'no_citable_evidence',
    gaps: [{ reason: 'conditions_not_met' }],
  });
  assert.equal(
    (await answerFromEvidence(packet({ evidence: [], held: [obj.id] }), options, complete)).state,
    'gap',
  );
  const hidden = {
    ...obj,
    verification: { status: 'constraints_matched', required: [{ found: true, displayed: false }] },
  };
  assert.equal(
    (await answerFromEvidence(packet({ evidence: [hidden] }, media), options, complete)).state,
    'gap',
  );
  assert.equal(calls, 0);
  const valid = packet({ evidence: [obj] }, media);
  assert.equal((await answerFromEvidence(valid, options, complete)).state, 'refused');
  assert.equal(calls, 1);
  const invalid = await answerFromEvidence(valid, options, async () => ' <tool_call>');
  assert.deepEqual(invalid, { state: 'invalid_output', valid: false, raw: ' <tool_call>' });
  const right = await answerFromEvidence(valid, options, async (t) =>
    JSON.stringify({ id: t.bindings[0].alias, page: 6, value: '1' }),
  );
  assert.deepEqual(right.answer, { page: 6, id: obj.id, value: '1' });
});
test('adds at most one peer under the same checks without replacing earlier choices', () => {
  const request = { view: 'locate', q: 'temperature profiles', kind: 'figure', required: ['rise'] };
  const lead = (id, page, score, extra = {}) => ({
    kind: 'figure',
    id,
    label: id,
    attachmentKey: 'A',
    page,
    score,
    ...extra,
  });
  const select = (rows, reason) =>
    compareRead(
      packet({ queries: [{ ids: rows.map((r) => r.id), reason }], candidates: rows }),
      request,
    );
  const first = lead('a', 1, 0.8),
    second = lead('b', 3, 0.78),
    peer = lead('p', 1, 0.74);
  assert.deepEqual(select([first, second, peer]), {
    q: request.q,
    required: request.required,
    forCitation: true,
    id: ['a', 'b', 'p'],
  });
  const foreign = lead('c', 1, 0.77, { attachmentKey: 'B' });
  assert.deepEqual(select([first, second, foreign, peer]).id, ['a', 'b', 'c']);
  assert.deepEqual(select([first, second, { ...peer, warning: 'duplicate_label' }]).id, ['a', 'b']);
  assert.deepEqual(select([first, second, { ...peer, attachmentKey: 'B' }]).id, ['a', 'b']);
  assert.equal(select([first], 'topic_conflict'), undefined);
  assert.equal(select([]), undefined);
  assert.throws(() => select([first, first]));
  assert.throws(() => select([{ ...first, kind: 'formula' }]));
  assert.throws(() => compareRead(packet({ queries: [{}, {}] }), request));
});

test('an explicit condition needs a displayed witness in the selected object', () => {
  const required = [
    { term: 'silver', location: { field: 'caption' }, found: true, displayed: true },
  ];
  const row = {
    ...obj,
    caption: 'silver',
    verification: { status: 'constraints_matched', required },
  };
  const r = packet({ evidence: [row] }, media);
  const allowed = turn(r, { scope: { required: ['SILVER'], panel: 'b' } });
  assert.equal(allowed.bindings.length, 1);
  assert.deepEqual(allowed.bindings[0].required, [
    { term: 'silver', location: { field: 'caption' } },
  ]);
  assert(!allowed.matchesSource({ ...allowed.bindings[0], required: [] }));
  for (const scope of [{ required: ['silver', 'gold'] }, { panel: 'a' }, { required: ['gold'] }]) {
    const rejected = turn(r, { scope });
    assert.equal(rejected.bindings.length, 0);
    assert.equal(data(rejected).evidence[0].citable, false);
  }
  assert.equal(
    turn(packet({ evidence: [obj] }, media), { scope: { required: ['silver'] } }).bindings.length,
    0,
  );
});

test('a shared physical object still needs separate evidence for each question', () => {
  const check = (term) => ({
    status: 'constraints_matched',
    required: [{ term, location: { field: 'caption' }, found: true, displayed: true }],
  });
  const r = packet(
    {
      evidence: [{ ...obj, caption: 'spring and autumn' }],
      queries: ['spring', 'autumn'].map((term) => ({
        selected: obj.id,
        verification: check(term),
      })),
    },
    media,
  );
  const scope = { required: ['spring'] };
  assert.equal(turn(r, { queryIndex: 0, scope }).bindings.length, 1);
  assert.equal(turn(r, { queryIndex: 1, scope }).bindings.length, 0);
});

test('a matching number from a different row or column cannot authorize a citation', () => {
  const cell = { row: ['one'], column: ['p'], value: '7' };
  const requestSha256 = createHash('sha256')
    .update(JSON.stringify([cell.row, cell.column, cell.value]))
    .digest('hex');
  const verification = {
    status: 'constraints_matched',
    required: [],
    cell: {
      status: 'matched',
      displayed: true,
      row: 2,
      column: 2,
      path: [
        [2, 2],
        [2, 1],
        [1, 2],
      ],
      requestSha256,
    },
  };
  const table = {
    columns: [1, 2, 3],
    rows: [
      [1, 'Group', 'p', 'q'],
      [2, 'one', '7', '7'],
      [3, 'two', '7', '7'],
    ],
  };
  const r = packet(
    { evidence: [{ ...obj, panel: undefined, kind: 'table', verification, table }] },
    media,
  );
  const t = turn(r, { scope: { cell } });
  assert.equal(t.bindings.length, 1);
  assert(t.matchesSource(t.bindings[0]));
  assert(!t.matchesSource({ ...t.bindings[0], cell: undefined }));
  assert(!t.matchesSource({ ...t.bindings[0], alias: 'unrelated' }));
  assert(!t.content[0].text.includes(requestSha256));
  for (const change of [{ row: ['two'] }, { column: ['q'] }, { value: '8' }]) {
    assert.equal(turn(r, { scope: { cell: { ...cell, ...change } } }).bindings.length, 0);
  }
});
