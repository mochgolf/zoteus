import { expect, it } from 'vitest';
import { literalRequest, panelRegion } from '../../src/features/search/evidence-constraints.js';
import { attribution } from '../../src/features/search/evidence-adaptive.js';
import { verifyObject } from '../../src/features/search/scientific.js';
it('requires literal terms in the same evidence, without searching the constraint as a topic', () => {
  const r = literalRequest('轨迹图 including stereo baseline');
  expect(r.q).toBe('轨迹图');
  expect(r.inferred).toEqual(['stereo baseline']);
  expect(verifyObject({ caption: 'Trajectory' }, r).status).toBe('insufficient');
  expect(
    verifyObject({ caption: 'Trajectory', panelText: ['(a) Stereo baseline'] }, r).status,
  ).toBe('constraints_matched');
});
it('intersects explicit and inferred terms and normalizes typography', () => {
  const r = literalRequest('图三，必须同时包含「wind」和“roll rate”。', ['pitch', 'wind']);
  expect(r.required).toEqual(['pitch', 'wind', 'roll rate']);
  expect(r.q).toBe('图三');
  expect(literalRequest('table; must contain wing loading').inferred).toEqual(['wing loading']);
  expect(literalRequest('表格，要求同一证据明确出现 Re').inferred).toEqual(['Re']);
  expect(literalRequest('image must mention “rotor and motor”').inferred).toEqual([
    'rotor and motor',
  ]);
  expect(literalRequest('实验结果，必须包含升力系数').inferred).toEqual(['升力系数']);
});
it('does not interpret negation or examples as mandatory literal matches', () => {
  for (const q of [
    '不要求出现模型',
    'not including noise',
    'may include damping',
    'must not contain wind',
    'including but not limited to X',
    'could include A or B',
    'including noise, for example',
  ]) {
    expect(literalRequest(q).required).toBeUndefined();
  }
});
it('removes a trailing object scope only when it belongs to a condition', () => {
  const q = '不同风速下的阻力曲线';
  expect(literalRequest(q + '，同一对象中必须包含「drag」')).toEqual({
    q,
    required: ['drag'],
    inferred: ['drag'],
  });
  expect(literalRequest('同一对象中不同角度的变化，必须包含「angle」').q).toBe(
    '同一对象中不同角度的变化',
  );
  expect(literalRequest(q + '，同一对象中')).toMatchObject({ q: q + '，同一对象中' });
});
it('limits the number of merged constraints', () => {
  expect(() =>
    literalRequest(
      'look including air',
      Array.from({ length: 12 }, (_, i) => String(i)),
    ),
  ).toThrow();
});
it('restricts named crops to one subregion of the parent', () => {
  const box = [10, 20, 110, 120];
  const part = { name: 'a', box: [10, 20, 60, 120] };
  expect(panelRegion(box, [part], 'a')).toEqual([0, 0, 0.5, 1]);
  expect(panelRegion(box, [part, part], 'a')).toBeUndefined();
  expect(panelRegion(box, [part], 'b')).toBeUndefined();
  expect(panelRegion(box, [{ ...part, box: [0, 0, 50, 80] }], 'a')).toBeUndefined();
  expect(panelRegion(box, [{ ...part, box: [50, 20, 20, 90] }], 'a')).toBeUndefined();
  expect(attribution('figure', '2', '', { state: 'cross_caption' }).citationStatus).toBe(
    'needs_review',
  );
});

it('keeps explicit conditions separate from prose and removes only an initial request verb', async () => {
  const { subjectQuery, literalRequest } =
    await import('../../src/features/search/evidence-constraints.js');
  for (const prefix of ['Please find ', 'Could you show me ', '请查找', '请帮忙定位']) {
    expect(subjectQuery(prefix + 'a gradient without the trace', 'formula')).toBe(
      'a gradient without the trace',
    );
  }
  expect(subjectQuery('do not find a sum', 'formula')).toBe('do not find a sum');
  expect(literalRequest('sum including the left and right neighbours').required).toBeUndefined();
  expect(literalRequest('sum must include the left and right neighbours').required).toEqual([
    'the left',
    'right neighbours',
  ]);
});
