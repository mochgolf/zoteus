import { expect, it } from 'vitest';
import { equationRequest, equationSupport } from '../../src/features/search/equation.js';
import { querySignals, rankObject } from '../../src/features/search/evidence-rank.js';
import { nomination } from '../../src/features/search/evidence.js';
import { locator, verifyObject } from '../../src/features/search/scientific.js';
import { namedPanel } from '../../src/features/search/evidence-constraints.js';

const ops = (q: string, expr: string) => equationSupport(equationRequest(q), expr);
it.each([
  ['sum across frequencies', 'A=\\sum_j f_j', 'sum'],
  ['函数的定积分', 'A=\\int_0^b f(t)dt', 'integral'],
  ['分段定义', 'x=\\begin{cases} x_1 & t>0 \\\\ x_2 & t<0 \\end{cases}', 'cases'],
  ['logarithmic transform', 'y=\\ln z', 'logarithm'],
  ['second derivative at the origin', "g''(0)=k", 'second'],
  ['偏导数', '\\partial_t u', 'partial'],
  ['sample average', '\\frac {1} {m} \\sum_{j=1}^m r_j', 'average'],
  ['协方差矩阵', '\\sum_j (y_j-b)(y_j-b)^{\\top}', 'covariance'],
  ['square root', '\\sqrt{x}', 'root'],
  ['向量范数', '\\lVert x \\rVert', 'norm'],
  ['连乘', '\\prod_{i=1}^N a_i', 'product'],
])('links %s to the formula, independently of notation', (q, expr, operation) => {
  expect(ops(q, expr)).toContain(operation);
  expect(ops(q, 'x=y')).toEqual([]);
});
it('keeps structural signals out of literal checks and never takes them from siblings', () => {
  const q = querySignals('integral of the measured signal');
  const sample = {
    kind: 'formula' as const,
    body: 'integral of the measured signal \\int',
    focus: null,
    bodyCos: 0.6,
    focusCos: 0.6,
    lexicalRank: 0,
    label: '1',
  };
  const rank = (latex: string) =>
    rankObject({ ...sample, payload: JSON.stringify({ latex }) }, q, 'auto');
  const right = rank('r=\\int a(t)dt'),
    sibling = rank('r=a(t)');
  expect(right.operations).toEqual(['integral']);
  expect(sibling.operations).toEqual([]);
  expect(right.score).toBeGreaterThan(sibling.score);
  expect(verifyObject({ latex: 'r=\\int a(t)dt' }, { required: ['integral'] }).status).toBe(
    'insufficient',
  );
});
it('does not equate a transposed product with an ordinary average', () => {
  const z = '\\frac{1}{m-1}\\sum (r-a)(r-a)^T';
  expect(ops('sample average', z)).toEqual([]);
  expect(ops('outer product', z)).toContain('covariance');
});
it.each(['C', 'D', 'M', 'I', 'V', 'X', 'L'])(
  'separates a panel %s and a Roman parent',
  (letter) => {
    const s = '看子图 ' + letter + ' 的趋势';
    expect(namedPanel(s)).toBe(letter.toLowerCase());
    expect(locator(s)).toBeUndefined();
    expect(locator(s + '，见图 IV')).toMatchObject({ kind: 'figure', label: '4' });
    expect(locator('图 IV')).toMatchObject({ kind: 'figure', label: '4', only: true });
  },
);
it('respects a comparator order under changes of scale and unrelated additions', () => {
  expect(nomination([-11, -8, -10])).toBe(1);
  expect(nomination([10, 16, 12, 0])).toBe(1);
  expect(nomination([0, 0])).toBe(0);
  expect(() => nomination([Infinity])).toThrow();
});
it('does not attribute an exponent on the other side of a definition to the coefficient', () => {
  expect(ops('quadratic coefficient', 'u_i^2 = q')).toContain('quadratic');
  expect(ops('quadratic coefficient', 'u_i = q^2')).toEqual([]);
});
it('recognizes TeX command boundaries at subscripts but not mid-command', () => {
  expect(ops('sum', '\\sum_1^n a_i')).toEqual(['sum']);
  expect(ops('sum', '\\summary_i')).toEqual([]);
});

it('does not give a degree to nested powers or to a derivative', () => {
  for (const lhs of ['\\frac{\\partial^2 z}{\\partial x^2}', 'c_{j^2}', 'f(y^2)', 'a^{23}']) {
    expect(ops('quadratic coefficient', lhs + ' = v')).toEqual([]);
  }
  expect(ops('cubic coefficient', 'b_{r+2}^{3(k)} = f')).toEqual(['cubic']);
  expect(ops('piecewise', 'A=\\left\\{x,y\\right\\}')).toEqual([]);
});

it.each([
  ['divergence of a field', 'F=\\nabla \\cdot u', 'F=\\nabla u', 'divergence'],
  ['梯度', 'L=∇v', 'L=∇×v', 'gradient'],
  ['旋度', 'r=∇×v', 'r=∇·v', 'curl'],
  ['exponential decay', 'g=\\operatorname{ e x p }(-t)', 'k=x^2', 'exponential'],
  ['concatenate the channels', 'u=\\mathrm{Concat}(z,h)', 'u=z+h', 'concatenate'],
  ['lower bound', 'f \\geq g', 'f \\leq g', 'lowerBound'],
  ['upper bound', 'f ≤ g', 'g ≥ f', 'upperBound'],
  ['state update', 'r_{k+1}=u_k', 'r_k=u_{k+1}', 'nextIndex'],
  ['输出方程', 'z(n)=q(n+1)', 'z(n+1)=q(n)', 'currentIndex'],
  ['defines X_i using a_i', 'X_i=a_i', 'a_i=X_i', 'defines=X_i'],
  ['定义r，利用Y', 'r=Y', 'Y=r', 'uses=Y'],
])('distinguishes %s from another role in the same notation', (q, yes, no, role) => {
  expect(ops(q, yes)).toContain(role);
  expect(ops(q, no)).not.toContain(role);
});
it('compares the defined location only within an indexed family on the page', () => {
  const left = 'f^{(2)}(z_j)=g_{j+1}-g_j';
  const right = 'f^{(2)}(z_{j+1})=g_j-g_{j+1}';
  const unrelated = 'h^{(2)}(z_{j+1})=g_j';
  const classify = (expr: string, ...page: string[]) =>
    equationSupport(
      equationRequest('left node and second derivative'),
      expr,
      page.map((expression) => ({ expression })),
    );
  expect(classify(left, unrelated)).toEqual(['second']);
  expect(classify(left, right, unrelated)).toEqual(['second', 'leftNode']);
  expect(classify(right, left)).toEqual(['second']);
});
it('never credits a negated request or a second definition as the defined variable', () => {
  expect(ops('without the gradient', 'w=∇f')).toEqual([]);
  expect(ops('defines b', 'c=x \\\\ b=y')).toEqual([]);
  expect(ops('defines p', 'P=q')).toEqual([]);
});
it('retains the role of the argument list, time and complementary weights', () => {
  expect(ops('a function of two arguments', 'Q(a,b)=a+b')).toContain('jointArguments');
  expect(ops('a function of two arguments', 'Q(a_{j,k})=a+b')).toEqual([]);
  expect(ops('temporal derivative', '\\frac{\\partial w}{\\partial t}=v')).toContain(
    'timeDerivative',
  );
  expect(ops('temporal derivative', 'w=\\frac{\\partial w}{\\partial t}')).toEqual([]);
  expect(ops('masked combination', 'q=s\\odot x+(1-s)\\odot y')).toContain('complementaryWeights');
  expect(ops('masked combination', 'q=s\\odot x+y')).toEqual([]);
  expect(ops('defines z', 'z+y=q')).toEqual([]);
});
