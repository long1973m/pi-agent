/**
 * v0.33 EX-1 — 图表下载
 *
 * 钉四件事：
 * 1. 抽取规则：内联 data URI 与相对文件都能认，外链 / 绝对路径 / 其他格式一律不认
 * 2. 下载只能读 reports/ 内的文件（目录穿越、兄弟目录 "reports2" 都拒绝）
 * 3. 格式不符 / 源文件缺失给出明确 code，不静默回落到另一个格式
 * 4. 路由的 Content-Type / Content-Disposition / 参数校验
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import assert from "node:assert/strict";
import express from "express";
import { request } from "node:http";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { extractChartImages } from "../report/chart-images.js";
import { ChartIndexService } from "../dashboard/services/chart-index.js";
import { createChartsRouter } from "../dashboard/routes/charts.js";

/**
 * 测试素材：内容不必是合法图片（下载只做字节搬运），但长度要超过
 * extractChartImages 的「图标」阈值（data URI < 500 字符会被跳过）。
 */
const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==" +
  "A".repeat(600);
const SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>' +
  "<!-- padding to pass icon threshold -->".repeat(20);

function imgTag(src: string, alt = ""): string {
  return `<p><img src="${src}" alt="${alt}" /></p>`;
}

describe("EX-1 抽取规则", () => {
  it("按文档顺序取图，内联 png / svg 都认", () => {
    const html = [
      imgTag(`data:image/png;base64,${PNG_B64}`, "销售额趋势"),
      imgTag(`data:image/svg+xml;base64,${Buffer.from(SVG).toString("base64")}`, "占比"),
    ].join("\n");
    const images = extractChartImages(html);
    expect(images.map((i) => i.kind)).toEqual(["png", "svg"]);
    expect(images[0].alt).toBe("销售额趋势");
    expect(images[1].source).toMatchObject({ type: "data", encoding: "base64" });
  });

  it("相对文件引用认 png / svg，并剥掉查询串", () => {
    const images = extractChartImages(imgTag("charts/a.png?v=2") + imgTag("fig.svg"));
    expect(images.map((i) => (i.source.type === "file" ? i.source.path : ""))).toEqual(["charts/a.png", "fig.svg"]);
  });

  it("外链 / 绝对路径 / 其他格式不认识（下载不会被引出去）", () => {
    const html = [
      imgTag("https://example.com/a.png"),
      imgTag("//cdn.example.com/a.png"),
      imgTag("/etc/passwd.png"),
      imgTag("a.jpg"),
      imgTag("a.gif"),
    ].join("");
    expect(extractChartImages(html)).toEqual([]);
  });

  it("emoji 与过短的 data URI 不算图表", () => {
    expect(extractChartImages(imgTag(`data:image/png;base64,${PNG_B64}`, "emoji icon"))).toEqual([]);
    expect(extractChartImages(imgTag("data:image/png;base64,AAA"))).toEqual([]);
  });
});

describe("EX-1 下载服务", () => {
  let projectDir: string;
  let reportsDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "pi-charts-"));
    reportsDir = join(projectDir, "reports");
    mkdirSync(reportsDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  /** 写一份带图片的旧式报告（无 manifest → 走 legacy 扫描） */
  function writeReport(name: string, body: string): void {
    writeFileSync(join(reportsDir, name), `<html><body>${body}</body></html>`, "utf-8");
  }

  it("内联 PNG 能读出来，字节完全一致", () => {
    writeReport("session-1000.html", imgTag(`data:image/png;base64,${PNG_B64}`, "图一"));
    const service = new ChartIndexService(projectDir);
    const chart = service.list({}).items[0];
    expect(chart.title).toBe("图一");

    const outcome = service.readAsset(chart.id, "png");
    assert.ok(outcome.ok);
    expect(outcome.mime).toBe("image/png");
    expect(outcome.data.equals(Buffer.from(PNG_B64, "base64"))).toBe(true);
    expect(outcome.baseName).toBe("图一");
  });

  it("请求 svg 但源是 png → CHART_FORMAT_UNAVAILABLE，不偷偷给 png", () => {
    writeReport("session-1001.html", imgTag(`data:image/png;base64,${PNG_B64}`));
    const service = new ChartIndexService(projectDir);
    const chart = service.list({}).items[0];

    const outcome = service.readAsset(chart.id, "svg");
    assert.equal(outcome.ok, false);
    if (!outcome.ok) {
      expect(outcome.code).toBe("CHART_FORMAT_UNAVAILABLE");
      expect(outcome.message).toContain("PNG");
    }
  });

  it("相对文件引用能读；src 指向 reports/ 之外时拒绝", () => {
    writeFileSync(join(reportsDir, "ok.png"), Buffer.from(PNG_B64, "base64"));
    writeReport("session-1002.html", imgTag("ok.png", "本地图"));
    const service = new ChartIndexService(projectDir);
    const chart = service.list({}).items[0];
    const outcome = service.readAsset(chart.id, "png");
    assert.ok(outcome.ok);

    // ../ 穿越到项目根，报告里能写出来，读取时必须被拦
    writeFileSync(join(projectDir, "secret.png"), Buffer.from(PNG_B64, "base64"));
    writeReport("session-1003.html", imgTag("../secret.png", "越界图"));
    const escaped = service.list({}).items.find((c) => c.title === "越界图");
    assert.ok(escaped);
    const denied = service.readAsset(escaped!.id, "png");
    assert.equal(denied.ok, false);
    if (!denied.ok) expect(denied.code).toBe("CHART_ASSET_MISSING");
  });

  it('兄弟目录 "reports2" 不算 reports/ 内部', () => {
    const sibling = join(projectDir, "reports2");
    mkdirSync(sibling, { recursive: true });
    writeFileSync(join(sibling, "x.png"), Buffer.from(PNG_B64, "base64"));
    writeReport("session-1004.html", imgTag("../reports2/x.png", "兄弟目录图"));
    const service = new ChartIndexService(projectDir);
    const chart = service.list({}).items.find((c) => c.title === "兄弟目录图");
    assert.ok(chart);
    const outcome = service.readAsset(chart!.id, "png");
    assert.equal(outcome.ok, false);
  });

  it("manifest 还在但来源报告被删 → CHART_ASSET_MISSING（不是 500）", () => {
    writeReport("session-1005.html", imgTag(`data:image/png;base64,${PNG_B64}`));
    writeFileSync(
      join(reportsDir, "manifest.json"),
      JSON.stringify({
        revision: 1,
        reports: [{
          id: "r-1005",
          file: "session-1005.html",
          charts: [{ id: "chart_0_r-1005", title: "旧图", generatedAt: "2026-01-01T00:00:00Z" }],
        }],
      }),
      "utf-8"
    );
    const service = new ChartIndexService(projectDir);
    expect(service.list({}).items[0].id).toBe("chart_0_r-1005");

    rmSync(join(reportsDir, "session-1005.html"));
    const outcome = service.readAsset("chart_0_r-1005", "png");
    assert.equal(outcome.ok, false);
    if (!outcome.ok) expect(outcome.code).toBe("CHART_ASSET_MISSING");
  });
});

// ===========================================================================
// 路由层
// ===========================================================================

async function requestApp(
  app: express.Application,
  path: string
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      const req = request({ hostname: "127.0.0.1", port: addr.port, path, method: "GET" }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          server.close();
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) });
        });
      });
      req.on("error", (err) => { server.close(); reject(err); });
      req.end();
    });
  });
}

describe("EX-1 下载路由", () => {
  let projectDir: string;
  let app: express.Application;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "pi-charts-route-"));
    const reportsDir = join(projectDir, "reports");
    mkdirSync(reportsDir, { recursive: true });
    writeFileSync(
      join(reportsDir, "session-2000.html"),
      `<html><body>${imgTag(`data:image/png;base64,${PNG_B64}`, "销售额 / 趋势")}</body></html>`,
      "utf-8"
    );
    app = express();
    app.use(createChartsRouter({ projectDir, cwd: projectDir } as any));
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("正常下载：Content-Type / 二进制 / 文件名（含中文走 filename*）", async () => {
    const service = new ChartIndexService(projectDir);
    const chart = service.list({}).items[0];

    const res = await requestApp(app, `/api/charts/${chart.id}/download?format=png`);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    const disposition = String(res.headers["content-disposition"]);
    expect(disposition).toContain("attachment;");
    expect(disposition).toContain(`filename="chart-${chart.id}.png"`);
    expect(disposition).toContain("filename*=UTF-8''");
    expect(res.body.equals(Buffer.from(PNG_B64, "base64"))).toBe(true);
  });

  it("文件名里的路径分隔符被消毒掉", async () => {
    const reportsDir = join(projectDir, "reports");
    writeFileSync(
      join(reportsDir, "session-2001.html"),
      `<html><body>${imgTag(`data:image/png;base64,${PNG_B64}`, "../../etc/passwd")}</body></html>`,
      "utf-8"
    );
    const service = new ChartIndexService(projectDir);
    const chart = service.list({}).items.find((c) => c.title === "../../etc/passwd");
    assert.ok(chart);

    const res = await requestApp(app, `/api/charts/${chart!.id}/download?format=png`);
    expect(res.status).toBe(200);
    expect(String(res.headers["content-disposition"])).not.toContain("/etc/passwd");
  });

  it("非法 id / 非法 format → 400", async () => {
    const badId = await requestApp(app, "/api/charts/..%2F..%2Fetc/download?format=png");
    expect(badId.status).toBe(400);

    const badFormat = await requestApp(app, "/api/charts/chart_x/download?format=webp");
    expect(badFormat.status).toBe(400);
    expect(JSON.parse(badFormat.body.toString()).error.code).toBe("INVALID_FORMAT");
  });

  it("图表不存在 / 格式缺失 → 404 且带明确 code", async () => {
    const missing = await requestApp(app, "/api/charts/nope/download?format=png");
    expect(missing.status).toBe(404);
    expect(JSON.parse(missing.body.toString()).error.code).toBe("CHART_NOT_FOUND");

    const service = new ChartIndexService(projectDir);
    const chart = service.list({}).items[0];
    const noSvg = await requestApp(app, `/api/charts/${chart.id}/download?format=svg`);
    expect(noSvg.status).toBe(404);
    expect(JSON.parse(noSvg.body.toString()).error.code).toBe("CHART_FORMAT_UNAVAILABLE");
  });
});

// ===========================================================================
// 前端入口（静态钉子：结构不许悄悄退回）
// ===========================================================================

describe("EX-1 前端下载入口", () => {
  const staticDir = join(dirname(fileURLToPath(import.meta.url)), "..", "dashboard", "static");
  const appJs = readFileSync(join(staticDir, "app.js"), "utf-8");
  const css = readFileSync(join(staticDir, "style.css"), "utf-8");

  it("图表列表与查看器都下载同一 endpoint，带项目头取 blob", () => {
    expect(appJs).toContain("downloadApiFile");
    expect(appJs).toContain("/download?format=${format}");
    expect(appJs).toContain('X-Project-Id');
    expect(appJs).toContain("filename\\*=UTF-8''"); // 服务端命名能被前端读到
  });

  it("看板 ECharts 卡用 getDataURL 导出 2 倍 PNG", () => {
    expect(appJs).toContain("chart.getDataURL({ type: \"png\", pixelRatio: 2");
    expect(appJs).toContain("data-download-card");
  });

  it("对话里的工具图片有下载按钮，走附件缓存", () => {
    expect(appJs).toContain("data-download-attachment");
    expect(appJs).toContain("/chat/attachment/");
    expect(css).toContain(".chat-thumb-download");
  });
});
