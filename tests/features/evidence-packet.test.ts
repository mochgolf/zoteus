import { createHash } from 'node:crypto';
import { verifyObject } from '../../src/features/search/scientific.js';
import { it, expect, vi } from 'vitest';
import { collect, packet, project } from '../../src/features/search/evidence-packet.js';
import { pdfRequest } from '../../src/features/search/evidence-pdf.js';
import { attribution } from '../../src/features/search/evidence-adaptive.js';

const table = {
  id: 'a',
  kind: 'table',
  detail: {
    grid: [
      ['Method', 'Delay (ms)', 'AC (%)'],
      ['A', '15', '20'],
      ['B', '17', '30'],
    ],
  },
};
it('keeps source grid coordinates and flags omitted rows and columns', () => {
  const { out } = project(
    table,
    { fields: ['content', 'units', 'headers'], rows: [3, 3, 7], columns: [1, 2] },
    1000,
  );
  expect(out).toMatchObject({
    table: {
      rows: [[3, 'B', '17']],
      columns: [1, 2],
      size: [3, 3],
      omittedRows: 2,
      omittedColumns: 1,
      possibleUnits: [{ column: 2, text: '(ms)' }],
    },
    missing: ['out_of_range'],
  });
});
it('never emits partial numeric cells or unmarked truncation', () => {
  const { out } = project(
    { ...table, caption: 'long caption '.repeat(50) },
    { fields: ['caption', 'content'] },
    100,
  );
  expect(out.truncated).toEqual(['caption', 'table']);
  expect(out.table).toBeUndefined();
});
it('deduplicates before sharing the budget and permits forced refresh', async () => {
  const read = vi.fn(async ({ id }) => packet({ ...table, id }));
  const tasks = ['a', 'a', 'b'].map((id) => ({ id, plan: { fields: ['content' as const] } }));
  const r = await collect(tasks, { held: ['b'], budget: 200 }, read);
  expect(read).toHaveBeenCalledOnce();
  expect(r.data.held).toEqual(['b']);
  expect(r.data.evidence[0]).toMatchObject({ id: 'a', table: { omittedRows: 0 } });
  const more = await collect(tasks, { held: ['a', 'b'], reread: true }, read);
  expect(more.data.evidence).toHaveLength(2);
  expect(read).toHaveBeenCalledTimes(3);
});
it('shares spare text capacity across complete rows in either request order', async () => {
  const grid = [['Run', 'Duration'], ...Array.from({ length: 12 }, (_, i) => ['trial', String(i)])];
  const small = { ...table, id: 'small' };
  const large = { ...table, id: 'large', detail: { grid } };
  const plan = { fields: ['content' as const, 'image' as const] };
  const budget = [large, small].reduce((n, data) => n + project(data, plan, 5000).used, 0);
  for (const order of [
    [large, small],
    [small, large],
  ]) {
    const read = vi.fn(async ({ id }) =>
      packet(id === large.id ? large : small, [
        { type: 'image', mimeType: 'image/png', data: Buffer.from(id).toString('base64') },
      ]),
    );
    const tasks = order.map(({ id }) => ({ id, plan }));
    const result = await collect(tasks, { budget }, read);
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.data.evidence).toMatchObject(
      order.map(({ id }, i) => ({
        id,
        image: i + 1,
        table: { omittedRows: 0 },
      })),
    );
    expect(result.images.map((image) => Buffer.from(image.data, 'base64').toString())).toEqual(
      order.map(({ id }) => id),
    );
    const short = await collect(tasks, { budget: budget - 1 }, read);
    const size = short.data.evidence.reduce((n, item) => n + JSON.stringify(item.table).length, 0);
    expect(size).toBeLessThan(budget);
    expect(short.data.evidence.find((r) => r.id === large.id)?.truncated).toContain('table');
  }
});
it('retains display, expression and number in one compact formula record', () => {
  const coords = {
    box: [10, 12, 220, 40],
    bodyBox: [10, 12, 90, 40],
    numberBox: [198, 19, 218, 32],
  };
  const formula = { ...coords, kind: 'formula', detail: { latex: 'x=y' } };
  expect(project(formula, { fields: ['content'] }, 100).out).toMatchObject({
    ...coords,
    content: 'x=y',
  });
});
it('labels one image per returned object and keeps failures local', async () => {
  const r = await collect(
    ['a', 'b', 'c'].map((id) => ({ id, plan: { fields: ['image'] } })),
    {},
    async ({ id }) =>
      id === 'b'
        ? packet({ reason: 'unmet_conditions' })
        : packet({ ...table, id }, [{ type: 'image', mimeType: 'image/png', data: 'iVBORw==' }]),
  );
  expect(r.images).toHaveLength(2);
  expect(r.data.evidence.map((x) => x.image)).toEqual([1, 2]);
  expect(r.data.gaps).toMatchObject([{ reason: 'unmet_conditions', id: 'b' }]);
  const message = packet(r.data, r.images);
  expect(message.content).toHaveLength(3);
  expect(message.content[0]).toMatchObject({ text: JSON.stringify(message.structuredContent) });
});
it('does not claim absent notes or unsupported units', () => {
  expect(
    project(
      {
        ...table,
        detail: {
          grid: [
            ['name', 'level'],
            ['A', '2'],
          ],
        },
      },
      { fields: ['notes', 'units'] },
      500,
    ).out.missing,
  ).toEqual(['units', 'notes']);
});
it('does not accept arbitrary paths, hints, unbounded requests or admin commands', () => {
  for (const v of [
    { op: 'info', path: 'file:///tmp/doc.pdf' },
    { op: 'cache_clear' },
    { op: 'pages', pages: [0] },
    { op: 'pages', pages: [1, 2, 3, 4, 5] },
    { op: 'search', query: 'a', url: 'https://example.org' },
    { op: 'chart', page: 3 },
    { op: 'chart', hints: {} },
  ])
    expect(pdfRequest.safeParse(v).success).toBe(false);
});
it('blocks incomplete parents', () => {
  expect(attribution('figure', '2', '', { state: 'incomplete' }).citationWarning?.reason).toBe(
    'incomplete_parent',
  );
});
it('keeps labelled panel text atomic, exposes omitted text, and lets a named panel take priority', () => {
  const detail = {
    caption: 'Plot',
    parts: [
      { name: 'a', text: '(a) red' },
      { name: 'b', text: '(b) cyan' },
    ],
  };
  const data = {
    kind: 'figure',
    caption: 'Plot',
    detail,
    verification: verifyObject(detail, { required: ['cyan'] }),
  };
  expect(project(data, { fields: ['caption'] }, 500).out).toMatchObject({
    panelCaptions: [
      { index: 1, name: 'a' },
      { index: 2, text: '(b) cyan' },
    ],
    verification: { required: [{ displayed: true }] },
  });
  const short = project(data, { fields: ['caption'] }, 58);
  expect(short.used).toBeLessThanOrEqual(58);
  expect(short.out).toMatchObject({
    omittedPanels: ['b'],
    truncated: ['panelCaptions'],
    verification: { supportOmitted: true, required: [{ found: true, displayed: false }] },
  });
  const named = project({ ...data, panel: 'b' }, { fields: ['panelCaptions'] }, 58);
  expect(named.out).toMatchObject({
    panelCaptions: [{ name: 'b', index: 2 }],
    verification: { required: [{ displayed: true }] },
  });
  expect(named.out.caption).toBeUndefined();
});
it('does not treat hidden cells, missing units, or context as displayed evidence', () => {
  const verification = verifyObject(table.detail, {
    cell: { row: ['B'], column: ['Delay (ms)'], value: '17 ms' },
    required: ['Delay'],
  });
  const data = { ...table, verification, context: { passages: ['Delay'] } };
  const hidden = project(
    data,
    { fields: ['content', 'context'], rows: [3], columns: [1, 2] },
    500,
  ).out;
  expect(hidden.verification).toMatchObject({
    cell: { displayed: false },
    required: [{ displayed: false }],
    supportOmitted: true,
  });
  expect(hidden.verification).not.toHaveProperty('cell.headers');
  expect(
    project(data, { fields: ['headers', 'content'], rows: [3], columns: [1, 2] }, 500).out
      .verification,
  ).toMatchObject({ cell: { displayed: true }, required: [{ displayed: true }] });
  expect(
    project(data, { fields: ['headers', 'content'], rows: [3], columns: [2] }, 500).out
      .verification,
  ).toMatchObject({ cell: { displayed: false } });
});
it('charges JSON escapes to the text budget and flags missing words', () => {
  const caption = '"\\\n'.repeat(50) + ' missing';
  const { out, used } = project(
    {
      kind: 'figure',
      detail: { caption },
      caption,
      verification: verifyObject({ caption }, { required: ['missing'] }),
    },
    { fields: ['caption'] },
    50,
  );
  expect(used).toBeLessThanOrEqual(50);
  expect(JSON.stringify(out.caption ?? '').length).toBeLessThanOrEqual(50);
  expect(out.verification).toMatchObject({ supportOmitted: true });
});

it('does not report an identical token in an earlier sibling as visible after truncation', () => {
  const detail = {
    kind: 'figure',
    caption: 'Fig. 2. (a) blue ' + 'text '.repeat(30) + '(b) blue',
    parts: [{ name: 'a' }, { name: 'b' }],
  };
  const verification = verifyObject(detail, { panel: 'b', required: ['blue'] });
  const { out } = project({ ...detail, detail, verification }, { fields: ['caption'] }, 55);
  expect(out.caption).toContain('blue');
  expect(out.verification).toMatchObject({ status: 'constraints_matched', supportOmitted: true });
});

it('retains the requested row, column and value binding when equal numbers occur elsewhere', () => {
  const detail = {
    grid: [
      ['Group', 'p', 'q'],
      ['one', '7', '7'],
      ['two', '7', '7'],
    ],
  };
  const keys = new Set();
  for (const [row, column] of [
    ['one', 'p'],
    ['one', 'q'],
    ['two', 'p'],
  ] as const) {
    const cell = { row: [row], column: [column], value: '7' };
    const verification = verifyObject(detail, { cell });
    const packet = project({ ...table, detail, verification }, { fields: ['content'] }, 500);
    const expected = createHash('sha256')
      .update(JSON.stringify([[row], [column], '7']))
      .digest('hex');
    expect(packet.out.verification).toMatchObject({
      cell: { status: 'matched', displayed: true, requestSha256: expected },
    });
    keys.add(expected);
  }
  expect(keys.size).toBe(3);
});
