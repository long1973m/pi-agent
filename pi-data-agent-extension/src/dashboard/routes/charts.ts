/**
 * Dashboard — 图表路由
 *
 * GET /api/charts?page=1&size=24&reportId=&dataset=
 * GET /api/charts/:chartId
 * GET /api/charts/:chartId/download?format=png|svg   (v0.33 EX-1)
 */

import { Router } from "express";
import type { Request, Response } from "express";
import { randomUUID } from "node:crypto";
import { ChartIndexService } from "../services/chart-index.js";
import { scopeOf, fallbackScope } from "../middleware/project-context.js";
import type { DashboardDependencies } from "../server.js";

/**
 * 下载文件名消毒：
 * - 去掉路径分隔符、引号、控制字符等，避免 Content-Disposition 头注入与本地落盘路径问题
 * - 过长截断；空标题回落到 chartId
 */
function safeBaseName(title: string, fallback: string): string {
  const cleaned = String(title || "")
    .replace(/[\\/:*?"<>|%\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return cleaned || fallback;
}

export function createChartsRouter(deps: DashboardDependencies): Router {
  const router = Router();
  // v0.18: 请求级作用域；未挂载中间件时（单测直接挂 router）回落到构造期 deps
  const scopeFor = (res: Response) => scopeOf(res, fallbackScope(deps));

  router.get("/api/charts", (req: Request, res: Response) => {
    try {
      const page = parseInt(req.query.page as string, 10) || undefined;
      const size = parseInt(req.query.size as string, 10) || undefined;
      const reportId = req.query.reportId as string | undefined;
      const dataset = req.query.dataset as string | undefined;

      // v0.18: projectDir 按请求解析（切换项目即换目录）
      const service = new ChartIndexService(scopeFor(res).projectDir);
      const result = service.list({ page, size, reportId, dataset });
      res.json({ data: result, meta: { requestId: randomUUID() } });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "获取图表列表失败";
      res.status(500).json({ error: { code: "CHARTS_LIST_ERROR", message: msg }, meta: { requestId: randomUUID() } });
    }
  });

  // v0.33 EX-1：图表下载。GET 不要求写令牌；projectDir 仍按请求解析
  router.get("/api/charts/:chartId/download", (req: Request, res: Response) => {
    const chartId = req.params.chartId as string;
    if (!/^[\w-]+$/.test(chartId)) {
      res.status(400).json({ error: { code: "INVALID_CHART_ID", message: "无效的图表 ID" }, meta: { requestId: randomUUID() } });
      return;
    }

    const format = String(req.query.format ?? "png").toLowerCase();
    if (format !== "png" && format !== "svg") {
      res.status(400).json({ error: { code: "INVALID_FORMAT", message: "format 只支持 png 或 svg" }, meta: { requestId: randomUUID() } });
      return;
    }

    const outcome = new ChartIndexService(scopeFor(res).projectDir).readAsset(chartId, format);
    if (!outcome.ok) {
      res.status(404).json({ error: { code: outcome.code, message: outcome.message }, meta: { requestId: randomUUID() } });
      return;
    }

    // 头部只放 ASCII 兜底名；真实文件名走 RFC 5987 的 filename*
    const asciiName = `chart-${chartId}.${format}`;
    const utf8Name = `${safeBaseName(outcome.baseName, chartId)}.${format}`;
    res.setHeader("Content-Type", outcome.mime);
    res.setHeader("Content-Length", outcome.data.length);
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(utf8Name)}`
    );
    res.end(outcome.data);
  });

  router.get("/api/charts/:chartId", (req: Request, res: Response) => {
    const chartId = req.params.chartId as string;
    if (!/^[\w-]+$/.test(chartId)) {
      res.status(400).json({ error: { code: "INVALID_CHART_ID", message: "无效的图表 ID" }, meta: { requestId: randomUUID() } });
      return;
    }

    const chart = new ChartIndexService(scopeFor(res).projectDir).get(chartId);
    if (!chart) {
      res.status(404).json({ error: { code: "CHART_NOT_FOUND", message: "图表不存在" }, meta: { requestId: randomUUID() } });
      return;
    }

    res.json({ data: chart, meta: { requestId: randomUUID() } });
  });

  return router;
}
