/**
 * Dashboard — 图表索引 Service
 *
 * 复用报告索引中的图表元数据：
 * 1. 从 manifest.json 提取图表列表
 * 2. 对旧报告兼容解析 HTML 中的 base64 图片
 * 3. 分页 + 筛选
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { ChartSummary, PaginatedResponse } from "../types.js";
import { extractChartImages } from "../../report/chart-images.js";

export type ChartDownloadFormat = "png" | "svg";

/** 下载结果：成功给出二进制与建议文件名，失败给出可映射成 404 的 code */
export type ChartAssetOutcome =
  | { ok: true; mime: "image/png" | "image/svg+xml"; data: Buffer; baseName: string }
  | { ok: false; code: "CHART_NOT_FOUND" | "CHART_ASSET_MISSING" | "CHART_FORMAT_UNAVAILABLE"; message: string };

/** 索引条目：summary 是对外字段，imageIndex 是它在来源报告里的图片下标（下载时用） */
interface ChartEntry {
  summary: ChartSummary;
  imageIndex: number;
}

/** manifest.json 结构（简化） */
interface ChartManifest {
  id: string;
  title: string;
  generatedAt: string;
  dataset?: string;
  sourceReportId: string;
  sourceReportFile: string;
  thumbnailUrl?: string;
  /** v0.21：图表对应的分析 provenance id */
  provenanceId?: string;
}

/**
 * 图表索引 Service
 */
export class ChartIndexService {
  private reportsDir: string;

  constructor(projectDir: string) {
    // resolve 后做前缀比较，避免 "reports2/xxx" 这类兄弟目录混进来
    this.reportsDir = resolve(join(projectDir, "reports"));
  }

  /**
   * 获取图表列表（分页 + 筛选）
   */
  list(params: {
    page?: number;
    size?: number;
    reportId?: string;
    dataset?: string;
  }): PaginatedResponse<ChartSummary> {
    const page = Math.max(1, params.page ?? 1);
    const size = Math.min(100, Math.max(1, params.size ?? 24));

    let charts = this.scanCharts();

    if (params.reportId) {
      charts = charts.filter((c) => c.sourceReportId === params.reportId);
    }
    if (params.dataset) {
      charts = charts.filter((c) =>
        c.dataset?.toLowerCase().includes(params.dataset!.toLowerCase())
      );
    }

    // 按生成时间倒序
    charts.sort((a, b) =>
      new Date(b.generatedAt).getTime() - new Date(a.generatedAt).getTime()
    );

    const total = charts.length;
    const totalPages = Math.max(1, Math.ceil(total / size));
    const start = (page - 1) * size;
    const items = charts.slice(start, start + size);

    return { items, total, page, size, totalPages };
  }

  /**
   * 获取单个图表详情
   */
  get(chartId: string): ChartSummary | null {
    const charts = this.scanCharts();
    return charts.find((c) => c.id === chartId) ?? null;
  }

  /**
   * v0.33 EX-1：读取图表二进制，供下载路由使用。
   *
   * 安全边界：
   * - 来源报告与图片文件都必须是 reports/ 目录内的普通文件（resolve + 前缀校验）
   * - 只认 png / svg；请求的 format 与源文件类型不符时明确说「没有这个格式」
   * - 任何一步说不清都不猜：返回结构化 code，路由映射成 404 + 人话
   */
  readAsset(chartId: string, format: ChartDownloadFormat): ChartAssetOutcome {
    const entry = this.scanEntries().find((e) => e.summary.id === chartId);
    if (!entry) {
      return { ok: false, code: "CHART_NOT_FOUND", message: "图表不存在" };
    }

    const reportPath = this.containedPath(entry.summary.sourceReport);
    if (!reportPath) {
      return { ok: false, code: "CHART_ASSET_MISSING", message: "图表来源文件不在 reports 目录内，拒绝读取" };
    }

    let html: string;
    try {
      html = readFileSync(reportPath, "utf-8");
    } catch {
      return { ok: false, code: "CHART_ASSET_MISSING", message: "图表来源报告已不存在" };
    }

    const image = extractChartImages(html)[entry.imageIndex];
    if (!image) {
      return { ok: false, code: "CHART_ASSET_MISSING", message: "图表源图片缺失（来源报告可能已更新，请刷新图表列表）" };
    }
    if (image.kind !== format) {
      return {
        ok: false,
        code: "CHART_FORMAT_UNAVAILABLE",
        message: `该图表没有 ${format.toUpperCase()} 源文件（可用格式：${image.kind.toUpperCase()}）`,
      };
    }

    let data: Buffer;
    if (image.source.type === "data") {
      data = image.source.encoding === "base64"
        ? Buffer.from(image.source.data, "base64")
        : Buffer.from(image.source.data, "utf-8");
    } else {
      const filePath = this.containedPath(image.source.path);
      if (!filePath) {
        return { ok: false, code: "CHART_ASSET_MISSING", message: "图表图片路径越界，拒绝读取" };
      }
      try {
        data = readFileSync(filePath);
      } catch {
        return { ok: false, code: "CHART_ASSET_MISSING", message: "图表图片文件已不存在" };
      }
    }

    return {
      ok: true,
      mime: format === "png" ? "image/png" : "image/svg+xml",
      data,
      baseName: entry.summary.title || chartId,
    };
  }

  // =========================================================================
  // Private
  // =========================================================================

  private scanCharts(): ChartSummary[] {
    return this.scanEntries().map((e) => e.summary);
  }

  /** 带图片下标的索引条目（manifest 顺序 / 旧报告文档顺序） */
  private scanEntries(): ChartEntry[] {
    if (!existsSync(this.reportsDir)) return [];

    // 尝试从 manifest 读取
    const manifestEntries = this.readManifestEntries();
    if (manifestEntries.length > 0) return manifestEntries;

    // Fallback: 扫描旧报告
    return this.scanLegacyEntries();
  }

  private readManifestEntries(): ChartEntry[] {
    const manifestPath = join(this.reportsDir, "manifest.json");
    if (!existsSync(manifestPath)) return [];

    try {
      const raw = readFileSync(manifestPath, "utf-8");
      const manifest = JSON.parse(raw) as {
        reports?: Array<{
          id: string;
          file: string;
          charts?: ChartManifest[];
        }>;
      };

      if (!manifest.reports) return [];

      const entries: ChartEntry[] = [];
      for (const report of manifest.reports) {
        // manifest 里 charts 的顺序就是报告文档顺序，下标即图片下标
        (report.charts ?? []).forEach((chart, imageIndex) => {
          entries.push({
            imageIndex,
            summary: {
              id: chart.id,
              title: chart.title,
              generatedAt: chart.generatedAt,
              sourceReport: chart.sourceReportFile || report.file,
              sourceReportId: chart.sourceReportId || report.id,
              dataset: chart.dataset,
              thumbnailUrl: chart.thumbnailUrl,
              provenanceId: chart.provenanceId,
            },
          });
        });
      }
      return entries;
    } catch {
      return [];
    }
  }

  private scanLegacyEntries(): ChartEntry[] {
    const entries: ChartEntry[] = [];
    if (!existsSync(this.reportsDir)) return entries;

    const files = readdirSync(this.reportsDir)
      .filter((f) => f.startsWith("session-") && f.endsWith(".html"))
      .sort()
      .reverse();

    for (const filename of files) {
      try {
        const content = readFileSync(join(this.reportsDir, filename), "utf-8");
        const reportId = filename.replace(".html", "");

        // 提取数据集
        const datasetsMatch = content.match(
          /<meta\s+name=["']datasets["']\s+content=["']([^"']*)["']/i
        );
        const datasets = datasetsMatch
          ? datasetsMatch[1].split(",").filter(Boolean)
          : [];

        // 提取时间
        const dateMatch = content.match(
          /<meta\s+name=["']generated-at["']\s+content=["']([^"']*)["']/i
        );
        const tsMatch = filename.match(/session-(\d+)\.html/);
        const generatedAt = dateMatch
          ? dateMatch[1]
          : tsMatch
            ? new Date(parseInt(tsMatch[1], 10)).toISOString()
            : "";

        // 提取图表（v0.33 EX-1：与下载共用同一套抽取规则，下标即顺序）
        const images = extractChartImages(content);
        images.forEach((image, imageIndex) => {
          entries.push({
            imageIndex,
            summary: {
              id: `chart_${reportId}_${imageIndex}`,
              title: image.alt || `图表 ${imageIndex + 1}`,
              generatedAt,
              sourceReport: filename,
              sourceReportId: reportId,
              dataset: datasets[0],
              // 不传输 base64（性能炸弹），前端按需从报告 HTML 中提取
              thumbnailUrl: undefined,
            },
          });
        });
      } catch {
        // 单文件解析失败不阻塞
      }
    }

    return entries;
  }

  /** 把 reports/ 下的相对路径解析成绝对路径；越界或指向目录本身时返回 null */
  private containedPath(rel: string): string | null {
    if (!rel) return null;
    const abs = resolve(this.reportsDir, rel);
    if (abs === this.reportsDir) return null;
    if (!abs.startsWith(this.reportsDir + sep)) return null;
    return abs;
  }
}
