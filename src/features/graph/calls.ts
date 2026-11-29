/* The functions a graph expression may call, shared by graph rows
 * (questions/graphSyntax.ts) and live film objects (films/live.ts). Kept
 * free of imports so a worker can read it. */

/** The functions a row may call, read as Desmos reads them (Epo 2026-11-18,
 * "the desmos one makes the most sense"): `log` is base 10 (`\log_{b}` base
 * b, `log(x, b)` too), `ln` natural; `root` is `\sqrt[n]{x}`, odd roots of
 * a negative number negative. */
export const CALLS: Record<string, (...args: number[]) => number> = {
  abs: Math.abs,
  acos: Math.acos,
  asin: Math.asin,
  atan: Math.atan,
  ceil: Math.ceil,
  cos: Math.cos,
  cosh: Math.cosh,
  cot: (a) => 1 / Math.tan(a),
  csc: (a) => 1 / Math.sin(a),
  exp: Math.exp,
  floor: Math.floor,
  ln: Math.log,
  log: (a, b) => (b === undefined ? Math.log10(a) : Math.log(a) / Math.log(b)),
  max: Math.max,
  min: Math.min,
  pow: Math.pow,
  root: (a, n) =>
    a < 0 && Number.isInteger(n) && n % 2 !== 0
      ? -((-a) ** (1 / n))
      : a ** (1 / n),
  sec: (a) => 1 / Math.cos(a),
  sin: Math.sin,
  sinh: Math.sinh,
  sqrt: Math.sqrt,
  tan: Math.tan,
  tanh: Math.tanh,
};
