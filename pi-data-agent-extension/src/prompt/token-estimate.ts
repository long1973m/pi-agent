/**
 * v0.25 P0-1 — token 粗略估算
 *
 * 不引入 tokenizer：CJK 按 1 字 ≈ 1 token，其余按 3.5 字符 ≈ 1 token。
 * 结果只用于界面展示，统一加「≈」，不参与任何预算决策（预算仍按字符算）。
 */

/** 估算 token 数（向上取整） */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(/[㐀-鿿豈-﫿]/g) ?? []).length;
  const rest = text.length - cjk;
  return Math.ceil(cjk + rest / 3.5);
}

/** 界面展示用：统一带「≈」，0 时显示 0 */
export function formatTokens(tokens: number): string {
  return tokens > 0 ? `≈${tokens.toLocaleString("en-US")}` : "0";
}
