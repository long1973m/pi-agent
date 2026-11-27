/**
 * 报告内图表图片的提取规则（v0.33 EX-1）
 *
 * 报告 HTML 里的图表有两种存法：
 * 1. 内联 data URI（`data:image/png;base64,...` / `data:image/svg+xml;base64,...`）
 * 2. 相对文件引用（`chart-001.png` / `fig.svg`，相对 reports/ 目录）
 *
 * 索引与下载必须用同一套规则，否则「清单里的第 N 张图」和「下载拿到第 N 张图」
 * 会对不上。这里只做「按文档顺序抽取、按规则过滤」，不碰文件系统。
 */

export type ChartImageKind = "png" | "svg";

export type ChartImageSource =
  | { type: "data"; encoding: "base64" | "text"; data: string }
  | { type: "file"; path: string };

export interface ChartImageRef {
  kind: ChartImageKind;
  source: ChartImageSource;
  alt: string;
}

/** 小于这个长度的 data URI 视为图标/占位符，不算图表（历史索引同样的阈值） */
const MIN_DATA_URI_LENGTH = 500;

/** 取标签属性值（支持双引号、单引号、无引号） */
function readAttr(tag: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i");
  const m = re.exec(tag);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3] ?? null;
}

/** 解析 src，认不出来就返回 null（外链、http(s)、其他格式一律不接受） */
function parseSrc(src: string): { kind: ChartImageKind; source: ChartImageSource } | null {
  const trimmed = src.trim();

  // 内联 data URI：只认 base64 形式的 png / svg
  const dataBase64 = /^data:image\/(png|svg\+xml);base64,(.+)$/is.exec(trimmed);
  if (dataBase64) {
    const kind: ChartImageKind = dataBase64[1].toLowerCase() === "png" ? "png" : "svg";
    return { kind, source: { type: "data", encoding: "base64", data: dataBase64[2].replace(/\s+/g, "") } };
  }
  // svg 也可能以 URL 编码明文内联（少见，但生产报告里出现过）
  const dataSvgPlain = /^data:image\/svg\+xml(?:;charset=utf-8)?,(.+)$/is.exec(trimmed);
  if (dataSvgPlain) {
    return { kind: "svg", source: { type: "data", encoding: "text", data: decodeURIComponent(dataSvgPlain[1]) } };
  }

  // 相对文件引用：只认 .png / .svg，且必须是相对路径（绝对路径/协议/协议相对都拒绝）
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) return null;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\")) return null;
  const clean = trimmed.split(/[?#]/)[0];
  const lower = clean.toLowerCase();
  if (lower.endsWith(".png")) return { kind: "png", source: { type: "file", path: clean } };
  if (lower.endsWith(".svg")) return { kind: "svg", source: { type: "file", path: clean } };
  return null;
}

/**
 * 按文档顺序抽取报告 HTML 里的图表图片。
 *
 * 过滤规则（与历史索引保持一致，见 build-index.ts / chart-index.ts）：
 * - alt 含 "emoji" 的跳过（图标）
 * - 过短的 data URI 跳过（阈值 500，覆盖两处旧实现）
 */
export function extractChartImages(html: string): ChartImageRef[] {
  const out: ChartImageRef[] = [];
  const tagRe = /<img\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html)) !== null) {
    const tag = m[0];
    const src = readAttr(tag, "src");
    if (!src) continue;
    const alt = readAttr(tag, "alt") ?? "";
    if (/emoji/i.test(alt)) continue;
    if (src.trim().startsWith("data:") && src.trim().length < MIN_DATA_URI_LENGTH) continue;

    const parsed = parseSrc(src);
    if (!parsed) continue;
    out.push({ kind: parsed.kind, source: parsed.source, alt });
  }
  return out;
}
