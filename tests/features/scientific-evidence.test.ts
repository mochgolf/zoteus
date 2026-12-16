import { expect, it } from 'vitest';
import {
  canonicalLabel,
  locator,
  numericText,
  verifyObject,
  measures,
} from '../../src/features/search/scientific.js';
import { querySignals, rankObject } from '../../src/features/search/evidence-rank.js';

it('uses explicit mentions as topical context only', () => {
  const row = {
    kind: 'table' as const,
    label: '1',
    payload: JSON.stringify({ caption: 'Table 1. Summary' }),
    body: 'Table 1. Summary',
    focus: 'Summary',
    refs: JSON.stringify([
      { rule: 'explicit', text: 'Latency benchmark 1234' },
      { rule: 'implicit', text: 'unrelated' },
    ]),
    anchorCos: 0.5,
    focusCos: 0.5,
    bodyCos: 0.5,
    lexicalRank: 0,
  };
  const score = (q: string) => rankObject(row, querySignals(q), 'auto');
  expect(score('latency benchmark')).toMatchObject({ coverage: 1, selfCoverage: 0 });
  expect(score('unrelated').coverage).toBe(0);
  expect(score('"latency"').contradicted).toBe(true);
  expect(score('1234').contradicted).toBe(true);
});

it('handles explicit labels without confusing a subpanel, year or other object type', () => {
  expect(canonicalLabel('XIV')).toBe('14');
  expect(locator('图十七')).toMatchObject({ kind: 'figure', label: '17', only: true });
  expect(locator('Table III')).toMatchObject({ kind: 'table', label: '3', only: true });
  expect(locator('Equation (4) extra')).toMatchObject({ only: false });
  expect(locator('Figure 3b')?.label).toBe('3b');
  expect(locator('2026')).toBeUndefined();
  expect(locator('Eq. (24)')?.label).toBe('24');
  const row = {
    kind: 'table' as const,
    label: 'iii',
    payload: '{}',
    body: '',
    focus: null,
    lexicalRank: 0,
    bodyCos: 0,
    focusCos: 0,
  };
  expect(rankObject(row, querySignals('图3'), 'auto').exactLabel).toBe(false);
});
it('aligns numeric forms while retaining signs and units', () => {
  expect(numericText('0.2650 s')).toEqual(numericText('265 ms'));
  expect(numericText('1,073')).toBe('1073');
  expect(numericText('3×10⁻⁴')).toBe(numericText('3e-4'));
  expect(measures('−265 ms')[0]).toMatchObject({ value: -0.265, unit: 's' });
  expect(measures('12%')[0]).toMatchObject({ value: 12, unit: '%' });
});
it('requires a single row, header path, value, unit and sign', () => {
  const d = {
    grid: [
      ['Setting', 'Controller', 'Rise (s)', 'Rise (s)'],
      ['', '', 'φ', 'θ'],
      ['Light', 'A', '0.1', '0.3'],
      ['Light', 'B', '0.2', '0.4'],
    ],
  };
  const cell = { row: ['Light', 'B'], column: ['Rise (s)', 'θ'], value: '400 ms' };
  expect(verifyObject(d, { cell })).toMatchObject({
    status: 'constraints_matched',
    cell: { row: 4, column: 4 },
  });
  for (const override of [
    { row: ['Light'] },
    { column: ['Rise (s)'] },
    { value: '0.3 s' },
    { value: '-400 ms' },
    { value: '400 mm' },
    { value: '0.4' },
    { value: '400 ms or 500 ms' },
  ]) {
    expect(verifyObject(d, { cell: { ...cell, ...override } }).status).toBe('insufficient');
  }
  expect(verifyObject({ grid: [...d.grid, d.grid[3]!] }, { cell }).status).toBe('insufficient');
  expect(verifyObject(d, { cell, required: ['B', 'unseen'] }).status).toBe('insufficient');
  expect(verifyObject({ caption: 'DQN2' }, { required: ['DQN'] }).status).toBe('insufficient');
  expect(verifyObject({ caption: 'RL' }, {}).status).toBe('unverified');
});

it('can discover an unsigned magnitude but rejects an incompatible explicit sign and cell', () => {
  const table = {
    grid: [
      ['Run', 'Change (%)'],
      ['A', '−20.15%'],
    ],
  };
  const row = {
    kind: 'table' as const,
    label: '1',
    payload: JSON.stringify(table),
    body: '',
    focus: null,
    lexicalRank: 0,
    bodyCos: 0,
    focusCos: 0,
  };
  const score = (q: string) => rankObject(row, querySignals(q), 'auto');
  expect(score('20.15%')).toMatchObject({ contradicted: false, magnitudeOnly: true });
  expect(score('−20.15%')).toMatchObject({ contradicted: false, magnitudeOnly: false });
  expect(score('+20.15%').contradicted).toBe(true);
  expect(
    verifyObject(table, { cell: { row: ['A'], column: ['Change (%)'], value: '20.15%' } }).status,
  ).toBe('insufficient');
});

it('requires one panel plus its parent definition, without borrowing from siblings or raw OCR', () => {
  const d = {
    caption: 'Rate of growth',
    raw: 'blue orange',
    parts: [
      { name: 'a', text: '(a) blue' },
      { name: 'b', text: '(b) orange' },
    ],
  };
  expect(verifyObject(d, { required: ['rate', 'orange'], panel: 'b' })).toMatchObject({
    status: 'constraints_matched',
    required: [
      { location: { field: 'caption' } },
      { location: { field: 'panelCaptions', index: 2 } },
    ],
  });
  for (const checks of [
    { required: ['blue', 'orange'] },
    { required: ['blue'], panel: 'b' },
    { panel: 'c' },
  ])
    expect(verifyObject(d, checks).status).toBe('insufficient');
  expect(
    verifyObject({ panelText: ['(a) blue (b) orange'] }, { required: ['blue', 'orange'] }).status,
  ).toBe('insufficient');
  expect(verifyObject({ ...d, parts: [...d.parts, d.parts[0]] }, { panel: 'a' }).status).toBe(
    'insufficient',
  );
});
it('restricts mandatory terms to the selected cell and its labels', () => {
  const d = {
    grid: [
      ['Run', 'Time (s)', 'Other'],
      ['Dry', '1', 'bad'],
      ['Wet', '2', 'good'],
    ],
    raw: 'Dry',
  };
  const cell = { row: ['Wet'], column: ['Time (s)'], value: '2 s' };
  expect(verifyObject(d, { cell, required: ['Wet', 'Time'] }).status).toBe('constraints_matched');
  for (const term of ['Dry', 'Other', 'good', '1'])
    expect(verifyObject(d, { cell, required: [term] }).status).toBe('insufficient');
});

it('does not treat panel-specific clauses embedded in a parent caption as shared definitions', () => {
  const d = {
    kind: 'figure',
    caption: 'Figure 3. Rate. (a) red. (b) blue.',
    parts: [{ name: 'a' }, { name: 'b' }],
  };
  expect(verifyObject(d, { panel: 'a', required: ['blue'] }).status).toBe('insufficient');
  expect(verifyObject(d, { required: ['red', 'blue'] }).status).toBe('insufficient');
  expect(verifyObject(d, { panel: 'b', required: ['Rate', 'blue'] }).status).toBe(
    'constraints_matched',
  );
});
