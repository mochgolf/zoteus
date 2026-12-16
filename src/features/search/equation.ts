/**
 * A query names operations. The equation itself supplies their witnesses.
 * Only relative position uses peers, and only their defined index.
 * Partial matches aid retrieval only. They cannot satisfy a literal check.
 */
const requests = {
  cases: /\b(?:piecewise|by cases|sign cases|conditional branches)\b|分段|分情况|分情形/i,
  sum: /\b(?:sum|summation|summing|summed)\b|求和|加总|累加|∑/i,
  product: /\b(?:product over|product operator)\b|连乘|∏/i,
  integral: /\b(?:integral|integrate|integration)\b|积分|∫/i,
  partial: /\bpartial derivatives?|mixed (?:spatial )?derivatives?\b|偏导|∂/i,
  timeDerivative: /\b(?:time|temporal) (?:partial )?derivatives?\b|时间(?:偏)?导/i,
  jointArguments:
    /\b(?:both\b[^.;]{1,100}\bas arguments|multiple arguments|multivariate|two arguments)\b|多元函数|两个自变量|多个参数/i,
  complementaryWeights:
    /\b(?:convex combination|linear interpolation|mask(?:ed|ing)?|complementary weights?)\b|凸组合|线性插值|掩码|互补权重/i,
  second: /\bsecond(?:[- ]order)?[- ](?:partial )?derivatives?\b|二阶(?:偏)?导/i,
  quadratic: /\bquadratic (?:term|coefficient)\b|二次项/i,
  cubic: /\bcubic (?:term|coefficient)\b|三次项/i,
  norm: /\bnorms?\b|范数/i,
  root: /\bsquare root\b|平方根|根号|√/i,
  logarithm: /\b(?:logarithm|logarithmic|log)\b|对数/i,
  average: /\b(?:arithmetic mean|sample mean|average over|sample average)\b|均值|平均值/i,
  gradient: /\bgradients?\b|梯度/i,
  divergence: /\bdivergence\b|散度/i,
  curl: /\bcurl\b|旋度/i,
  exponential: /\b(?:exp|exponential)\b|指数(?:型|函数|衰减|增长)/i,
  concatenate: /\bconcat(?:enat\w*)?\b|拼接|串接/i,
  lowerBound: /\blower bound\b|下界/i,
  upperBound: /\bupper bound\b|上界/i,
  nextIndex:
    /\bnext[- ](?:state|step|time|index)|\bstate (?:update|transition|recursion)|下一(?:时刻|步|状态)|状态(?:递推|转移|更新)/i,
  currentIndex:
    /\b(?:current[- ](?:state|output|step)|output (?:map|equation))\b|当前(?:时刻|步)|输出方程/i,
  rightNode: /\bright (?:of|grid|node)|右侧(?:格点|节点|网格)|右邻/i,
  leftNode: /\bleft (?:of|grid|node)|左侧(?:格点|节点|网格)|左邻/i,
  covariance: /\b(?:sample covariance|covariance matrix|outer products?)\b|协方差|外积/i,
};

type Operation = keyof typeof requests;
const operations = Object.keys(requests) as Operation[];

type Feature = Operation | `${'defines' | 'uses'}=${string}`;

export function equationRequest(text: string) {
  const wanted: Feature[] = operations.filter((op) => {
    const m = requests[op].exec(text);
    return (
      m &&
      !/(?:\b(?:not|without|excluding|no)\s+(?:the\s+)?|不含|排除|没有)$/i.test(
        text.slice(0, m.index),
      )
    );
  });
  // A named variable in an explicit role is stronger than a free token.
  // Preserve case and subscripts. A mere mention creates no requirement.
  const names =
    /(\bdefines?|\bsolv(?:e|ing) for|\busing|\bin terms of|定义|求解|利用)\s*\$?([A-Za-zα-ωΑ-Ω](?:_\{?[a-zA-Z0-9]+\}?)?)(?![a-zA-Z0-9_])/giu;
  for (const [, verb, symbol] of text.matchAll(names)) {
    const role = /^(using|in terms of|利用)$/i.test(verb!) ? 'uses' : 'defines';
    if (role === 'uses' && symbol === 'a' && /\busing a [a-z]{2,}/i.test(text)) continue;
    wanted.push((role + '=' + symbol!.replace(/[{}]/g, '')) as Feature);
  }
  return [...new Set(wanted)];
}

// Only an exponent on the defined symbol names its order. A power
// nested in a fraction, a subscript or an argument belongs to that term.
function definedOrder(text: string) {
  const equals = text.indexOf('=');
  if (equals < 0) return;
  const left = text.slice(0, equals).replace(/\s/g, '');
  if (/\\(?:d?frac|tfrac|partial|sum|prod|int)(?![a-zA-Z])|[∂∫∑]/.test(left)) return;
  let depth = 0;
  for (let i = 0; i < left.length; i++) {
    const ch = left[i]!;
    if ('{[('.includes(ch)) depth++;
    else if ('}])'.includes(ch)) depth--;
    else if (!depth && ch === '^') return /^\{?(\d+)(?!\d)/.exec(left.slice(i + 1))?.[1];
    else if (!depth && '+-*/'.includes(ch)) return;
    if (depth < 0) return;
  }
}

// Keep index shifts tied to their side of the relation. In particular the
// occurrence of i+1 in a stencil does not tell us where it is evaluated.
// Keep the first definition separate if a display contains several lines.
function definition(text: string) {
  const line = text
    .split(/\\\\/u, 1)[0]!
    .replace(/\\(?:begin|end)\s*\{[^}]*\}(?:\s*\{[ rcl|]+\})?/g, '')
    .replace(
      /\\(?:left|right|big[glr]?|mathrm|mathit|mathbf|mathsf|mathtt|mathcal|boldsymbol|pmb|operatorname\*?)(?![a-zA-Z])|\\[,;! ]/g,
      '',
    )
    .replace(/\\(geq?|leq?|gets|leftarrow|equiv|coloneqq)(?![a-zA-Z])/g, (_, command) =>
      command.startsWith('ge') ? '≥' : /^leq?$/.test(command) ? '≤' : '=',
    )
    .replace(/[\s&]/g, '')
    .replace(/([_^])\{([^{}]*)\}/g, (_, mark, index) => mark + index.replace(/[=,]/g, ':'))
    .replace(/[{}]/g, '')
    .replace(/−/g, '-');
  const rel = /[=≥≤<>←]/.exec(line);
  const lhs = rel ? line.slice(0, rel.index) : '';
  const rhs = rel ? line.slice(rel.index + rel[0].length) : line;
  const shifted = /(?:_|\(|\[)([a-z])([+-]1)?[)\]]?$/i.exec(lhs);
  const shift = shifted ? Number(shifted[2] ?? 0) : undefined;
  const family = shifted
    ? lhs.slice(0, shifted.index) + shifted[0].replace(/[+-]1/, '')
    : undefined;
  return { lhs, rhs, shift, family, rel: rel?.[0] };
}

export function equationSupport(
  wanted: Feature[],
  equation: string,
  siblings?: { expression?: string }[],
) {
  // Layout engines split commands from braces, and may use a cases environment
  // or an aligned display with a left brace. Do not depend on variable names.
  const text = equation.replace(/\\(?:tag|label)\s*\{[^}]*\}/g, '');
  const compact = text.replace(/[\s{}]/g, '');
  const sum = /\\sum(?![a-zA-Z])|∑/.test(text);
  const normalized = /\\(?:d?frac|tfrac)1[^+=]*?\\sum|1\/\w+∑/.test(compact);
  const transpose = /\^(?:T|\\(?:top|intercal)|\\(?:mathsf|mathrm)T)|ᵀ/.test(compact);
  const order = definedOrder(text);
  const { lhs, rhs, shift, family, rel } = definition(text);
  // Infer relative position only within the same family of defined
  // quantities. A zero shift on its own does not mean "left".
  const offsets =
    family && siblings
      ? siblings.flatMap(({ expression }) => {
          if (!expression) return [];
          const peer = definition(expression);
          return peer.family === family && peer.shift !== undefined ? [peer.shift] : [];
        })
      : [];
  const diff =
    /(?:\\partial|∂|d)\^2(?!\d)|\\prime\\prime|''|″/.test(compact) || /\^\(2\)[([]/.test(lhs);
  const nabla = text
    .replace(/\\nabla(?![a-zA-Z])/g, '∇')
    .replace(/\\(?:cdot|bullet)(?![a-zA-Z])/g, '·')
    .replace(/\\times(?![a-zA-Z])/g, '×')
    .replace(/[\s{}]/g, '');
  const form: Record<Operation, boolean> = {
    cases:
      /\\begin(?:d?cases|rcases)|otherwise/.test(compact) ||
      (/\\left\s*\\\{/.test(text) && /\\\\|\\(?:text|mathrm)\s*\{\s*if\b/.test(text)),
    sum,
    product: /\\prod(?![a-zA-Z])|∏/.test(text),
    integral: /\\o?i{1,3}nt(?![a-zA-Z])|∫/.test(text),
    partial: /\\partial(?![a-zA-Z])|∂/.test(text),
    timeDerivative:
      /\\(?:partial|mathrm)d?t(?![a-z])|∂t|\\(?:d?frac|tfrac)d.*dt|\/dt|\\dot(?![a-z])/.test(lhs),
    jointArguments: /\([^(),]+,[^()]+\)/.test(lhs),
    complementaryWeights: /(?:\(1-[^()]+\))/.test(rhs) && rhs.includes('+'),
    second: diff,
    gradient: /∇(?![·⋅×^])|\\grad(?![a-zA-Z])/.test(nabla),
    divergence: /∇[·⋅]|\\(?:operatorname|mathrm)div(?![a-zA-Z])/.test(nabla),
    curl: /∇×|\\curl(?![a-zA-Z])/.test(nabla),
    exponential: /(?:exp[([\\]|e\^)/i.test(rhs),
    concatenate: /(?:concat|cat)[([\\]/i.test(rhs),
    lowerBound: rel === '≥' || rel === '>',
    upperBound: rel === '≤' || rel === '<',
    nextIndex: shift === 1,
    currentIndex: shift === 0,
    rightNode:
      shift !== undefined && offsets.some((x) => x < shift) && offsets.every((x) => x <= shift),
    leftNode:
      shift !== undefined && offsets.some((x) => x > shift) && offsets.every((x) => x >= shift),
    quadratic: order === '2',
    cubic: order === '3',
    norm: /\\(?:lVert|rVert|Vert)(?![a-zA-Z])|\\\||‖/.test(text),
    root: /\\sqrt(?![a-zA-Z])|√/.test(text),
    logarithm: /\\(?:log|ln|lg)(?![a-zA-Z])/.test(text),
    average: normalized && !transpose,
    covariance: sum && transpose,
  };
  return wanted.filter((op) => {
    if (!op.includes('=')) return form[op as Operation];
    const [role, symbol] = op.split('=');
    const side = role === 'defines' ? lhs : rhs;
    if (role === 'defines' && (rel !== '=' || /^[^(]*[+*/]/.test(side) || side.startsWith('\\')))
      return false;
    const tokens = side.replace(/\\[a-zA-Z]+/g, ' ').match(/[A-Za-zα-ωΑ-Ω](?:_[a-zA-Z0-9]+)?/gu);
    return role === 'defines' ? tokens?.[0] === symbol : tokens?.includes(symbol!);
  });
}
