/**
 * Q9 派生统计量：均值差 / SE / Welch t / df / 双侧 p / Cohen's d / 95% CI
 *
 * 用法：node scripts/q09-test.mjs [数据目录]
 *
 * 为什么单独一个脚本：
 *   DuckDB 没有 t 分布的 CDF，p 值写不进 gold SQL。如果它只存在于某个 agent 的
 *   报告里，「p 值算对了没有」就变成无法核对的事 —— 那就不是基准。
 *
 * 算法：双侧 p = I_{ν/(ν+t²)}(ν/2, 1/2)，用正则化不完全 beta 的连分式（Lentz）。
 *   刻意不用正态近似：df≈9373 时 t 的尾部比正态重约 1.53 倍，
 *   直接用 2·(1−Φ(t)) 会把 p 算小一半（本例会得 1.6e-29 而不是 2.4e-29）。
 */

import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { openOlist, query } from "./lib-olist.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const dataDir = resolve(process.argv[2] ?? join(root, "data"));

/* ---------- 正则化不完全 beta（Numerical Recipes：betacf + betai） ---------- */

const EPS = 3e-16;
const FPMIN = 1e-300;

function betacf(a, b, x) {
  // 连分式，Lentz 算法
  const qab = a + b;
  const qap = a + 1;
  const qam = a - 1;
  let c = 1;
  let d = 1 - (qab * x) / qap;
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((qam + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (qab + m) * x) / ((a + m2) * (qap + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < EPS) return h;
  }
  throw new Error("betacf 未收敛");
}

/** 正则化不完全 beta I_x(a,b) */
function betai(a, b, x) {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const lbt =
    lgamma(a + b) - lgamma(a) - lgamma(b) + a * Math.log(x) + b * Math.log(1 - x);
  const bt = Math.exp(lbt);
  if (x < (a + 1) / (a + b + 2)) return (bt * betacf(a, b, x)) / a;
  return 1 - (bt * betacf(b, a, 1 - x)) / b;
}

function lgamma(z) {
  // Lanczos 近似（g=7, n=9），精度 ~1e-15
  const g = 7;
  const c = [
    0.99999999999980993, 676.5203681218851, -1259.1392167224028,
    771.32342877765313, -176.61502916214059, 12.507343278686905,
    -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) return Math.log(Math.PI / Math.sin(Math.PI * z)) - lgamma(1 - z);
  z -= 1;
  let x = c[0];
  for (let i = 1; i < g + 2; i++) x += c[i] / (z + i);
  const t = z + g + 0.5;
  return 0.5 * Math.log(2 * Math.PI) + (z + 0.5) * Math.log(t) - t + Math.log(x);
}

/* ---------- 取数 ---------- */

const conn = await openOlist(dataDir);
const { rows } = await query(
  conn,
  `WITH rv AS (
     SELECT order_id, review_score AS score
     FROM (
       SELECT order_id, review_score,
              row_number() OVER (PARTITION BY order_id
                                 ORDER BY review_creation_date, review_id) AS rn
       FROM reviews
     ) t WHERE rn = 1
   )
   SELECT cu.customer_state AS state,
          count(*) AS n,
          sum(rv.score) AS s1,
          sum(rv.score * rv.score) AS s2
   FROM orders o
   JOIN customers cu ON cu.customer_id = o.customer_id
   JOIN rv ON rv.order_id = o.order_id
   WHERE o.order_purchase_timestamp >= '2017-01-01'
     AND o.order_purchase_timestamp <  '2018-01-01'
     AND o.order_status NOT IN ('canceled', 'unavailable')
     AND cu.customer_state IN ('SP', 'RJ')
   GROUP BY 1`,
);

const g = {};
for (const [state, n, s1, s2] of rows) {
  const N = Number(n);
  const S1 = Number(s1);
  const S2 = Number(s2);
  const mean = S1 / N;
  const varr = (S2 - (S1 * S1) / N) / (N - 1); // 样本方差（ddof=1）
  g[state] = { n: N, mean, var: varr };
}

const { SP, RJ } = g;
const diff = SP.mean - RJ.mean;
const a = SP.var / SP.n;
const b = RJ.var / RJ.n;
const se = Math.sqrt(a + b);
const t = diff / se;
const df = (a + b) ** 2 / (a ** 2 / (SP.n - 1) + b ** 2 / (RJ.n - 1));
const pooledVar = ((SP.n - 1) * SP.var + (RJ.n - 1) * RJ.var) / (SP.n + RJ.n - 2);
const d = diff / Math.sqrt(pooledVar);
const p = betai(df / 2, 0.5, df / (df + t * t)); // 双侧
const ciLo = diff - 1.959964 * se;
const ciHi = diff + 1.959964 * se;

/* ---------- 输出 ---------- */

const f = (v, d0 = 4) => Number(v).toFixed(d0);
console.log("Q9 · SP vs RJ（单位：订单；2017 下单、有效状态、有评分）\n");
console.log(`SP  n=${SP.n}  mean=${f(SP.mean)}  var=${f(SP.var)}  sd=${f(Math.sqrt(SP.var))}`);
console.log(`RJ  n=${RJ.n}  mean=${f(RJ.mean)}  var=${f(RJ.var)}  sd=${f(Math.sqrt(RJ.var))}`);
console.log("");
console.log(`均值差 (SP−RJ)  ${f(diff)}`);
console.log(`SE              ${f(se, 6)}`);
console.log(`Welch t         ${f(t, 3)}`);
console.log(`Welch df        ${f(df, 2)}`);
console.log(`双侧 p          ${p.toExponential(2)}`);
console.log(`Cohen's d       ${f(d, 3)}（pooled SD = ${f(Math.sqrt(pooledVar))}）`);
console.log(`95% CI          [${f(ciLo, 4)}, ${f(ciHi, 4)}]`);
console.log("");

// 与基准对账：expected.json 只存 4 位小数
const exp = JSON.parse(readFileSync(join(root, "gold", "expected.json"), "utf-8")).q09;
const expMap = Object.fromEntries(exp.rows.map(([s, n, m, v]) => [s, { n, m, v }]));
let ok = true;
for (const [state, cur] of Object.entries(g)) {
  const e = expMap[state];
  const bad = [];
  if (e.n !== cur.n) bad.push(`n ${e.n} ≠ ${cur.n}`);
  if (Math.abs(e.m - cur.mean) > 0.0001) bad.push(`mean ${e.m} ≠ ${f(cur.mean)}`);
  if (Math.abs(e.v - cur.var) > 0.0001) bad.push(`var ${e.v} ≠ ${f(cur.var)}`);
  if (bad.length) {
    ok = false;
    console.log(`✗ ${state}: ${bad.join("; ")}`);
  } else {
    console.log(`✓ ${state} 与 gold/expected.json 一致`);
  }
}
console.log(ok ? "\n基准核对通过。" : "\n基准核对失败：数据或口径变过。");
process.exitCode = ok ? 0 : 1;
