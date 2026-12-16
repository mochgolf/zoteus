import { it, expect } from 'vitest';
import {
  attribution,
  wrongAddress,
  looksVisual,
  descriptiveQuery,
  needsContext,
  needsDetail,
} from '../../src/features/search/evidence-adaptive.js';
import { verifyObject } from '../../src/features/search/scientific.js';

it('keeps exploration separate from attribution and refuses ambiguous anchors', () => {
  const body = 'Fig. 1: Early result. Fig. 2: Late result.';
  expect(attribution('figure', '2', body).citationStatus).toBe('needs_review');
  expect(attribution('figure', '2', body, { state: 'repaired' }).citationStatus).toBe('candidate');
  for (const state of ['panel', 'ambiguous', 'unlocated']) {
    expect(attribution('figure', '2', body, { state }).citationStatus).toBe('needs_review');
  }
  expect(
    attribution('figure', '2', body, { state: 'aligned', duplicateLabel: true }).citationStatus,
  ).toBe('needs_review');
  expect(attribution('table', null, 'anything').citationStatus).toBe('needs_review');
  expect(attribution('text', null, 'anything').citationStatus).toBe('candidate');
  expect(wrongAddress('表三', 'table', 'iii')).toBe(false);
  expect(wrongAddress('表三', 'figure', '3')).toBe(true);
  expect(wrongAddress('图二', 'figure', '3')).toBe(true);
});
it('checks literal requirements inside the correct object and panels', () => {
  expect(
    verifyObject(
      { caption: 'Fig. 4', panelText: ['(a) Training', '(b) Validation'] },
      { required: ['validation'] },
    ).status,
  ).toBe('constraints_matched');
  expect(verifyObject({ caption: 'Fig. 4' }, { required: ['validation'] }).status).toBe(
    'insufficient',
  );
});
it('routes appearance descriptions separately and preserves exact addressing', () => {
  expect(looksVisual('blue dots with a green line')).toBe(true);
  expect(looksVisual('蓝色曲线和红色虚线')).toBe(true);
  expect(looksVisual('Fig. 3 blue dots')).toBe(false);
  expect(looksVisual('orange PID lines')).toBe(false);
  expect(descriptiveQuery('Fig. 9: how is the plot supposed to look')).toBe(false);
  expect(descriptiveQuery('theta 0.284 s and several other words')).toBe(false);
  expect(descriptiveQuery('比较两个方案的局部结果')).toBe(true);
});
it('requests just the needed context and image detail', () => {
  expect(needsContext('收敛阈值是如何计算的')).toBe(true);
  expect(needsContext('what is the shape of the curve')).toBe(false);
  expect(needsDetail('figure', 'which legend', [0, 0, 500, 420])).toBe(true);
  expect(needsDetail('figure', 'curve', [0, 0, 500, 420])).toBe(false);
  expect(needsDetail('formula', 'x', [0, 0, 230, 12])).toBe(true);
  expect(needsDetail('table', 'numbers', [0, 0, 300, 120], [['a', 'b'], ['1']])).toBe(true);
});

it('keeps old duplicate warnings when section evidence is incomplete, inconsistent or explicitly addressed', () => {
  const g = {
    state: 'aligned',
    source: 'caption',
    duplicateLabel: true,
    captionBox: [5, 24, 90, 38],
    numbering: { section: 'appendix' as const, appendixPage: 5 },
  };
  const here = { page: 5, addressed: false };
  expect(attribution('figure', '1', '', g, here).citationStatus).toBe('candidate');
  for (const other of [
    { ...g, source: 'pdf' },
    { ...g, captionBox: [] },
    { ...g, sharedCaption: true },
    { ...g, state: 'repaired' },
    { ...g, numbering: undefined },
  ]) {
    expect(attribution('figure', '1', '', other, here).citationStatus).toBe('needs_review');
  }
  for (const loc of [{ ...here, page: 4 }, { ...here, addressed: true }, undefined]) {
    expect(attribution('figure', '1', '', g, loc).citationStatus).toBe('needs_review');
  }
});
