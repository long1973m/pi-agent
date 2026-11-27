/**
 * v0.33 EX-3 — 看板快照
 *
 * 钉四件事（spec 5.3 / 5.4）：
 * 1. 生成物自包含：不出现 http(s):// 外链，ECharts 内联
 * 2. 每张卡带 provenance 脚注（卡片 ID / 更新时间 / SQL）
 * 3. 上限：卡片 >8 拒绝；文件 >8MB 拒绝；ECharts 缺失时明确报错
 * 4. 回取只认服务端自己的命名，路径不外扩
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import express from "express";
import { request } from "node:http";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createExploreRouter } from "../dashboard/routes/explore.js";

import {
  renderBoardSnapshot,
  saveBoardSnapshot,
  SnapshotError,
  SNAPSHOT_MAX_CARDS,
} from "../dashboard/services/board-snapshot.js";
import { readSnapshot } from "../dashboard/services/board-snapshot-store.js";
import type { DashboardCard } from "../exploration/types.js";

const ECHARTS_STUB = "window.echarts = { init: function () { return { setOption: function () {}, dispose: function () {}, resize: function () {} }; } };";

function card(over: Partial<DashboardCard> = {}): DashboardCard {
  return {
    id: "c1",
    title: "每日销售额",
    rationale: "按日汇总，观察趋势",
    type: "bar",
    sql: "SELECT day, SUM(amount) AS total FROM orders GROUP BY day ORDER BY day",
    x: "day",
    y: "total",
    limit: 500,
    updatedAt: "2026-11-27T00:00:00Z",
    ...over,
  };
}

function data(cardId = "c1", rows: unknown[][] = [["2026-11-01", 100], ["2026-11-02", 200]]) {
  return { cardId, columns: ["day", "total"], rows, rowCount: rows.length, truncated: false, empty: rows.length === 0 };
}

describe("EX-3 快照 HTML", () => {
  it("自包含：正文与内联脚本里都没有 http(s) 外链", () => {
    const html = renderBoardSnapshot({
      projectName: "销售分析",
      generatedAt: new Date("2026-11-27T10:00:00Z"),
      cards: [{ card: card(), data: data() }],
      echartsJs: ECHARTS_STUB,
    });

    // 去掉内联 ECharts（真实库内含许可证 URL 与 SVG 命名空间），其余部分不许有外链
    const withoutEcharts = html.replace(ECHARTS_STUB, "");
    expect(withoutEcharts).not.toMatch(/https?:\/\//i);
    expect(withoutEcharts).not.toContain("<link");
    expect(withoutEcharts).not.toContain("src=\"http");
  });

  it("含 provenance 脚注与「静态快照」说明", () => {
    const html = renderBoardSnapshot({
      projectName: "销售分析",
      generatedAt: new Date("2026-11-27T10:00:00Z"),
      cards: [{ card: card(), data: data() }],
      echartsJs: ECHARTS_STUB,
    });
    expect(html).toContain("静态快照");
    expect(html).toContain("c1");
    expect(html).toContain("SQL：");
    expect(html).toContain("2026-11-27T00:00:00Z");
  });

  it("KPI / 表格 / 图表三类卡片各自成块", () => {
    const html = renderBoardSnapshot({
      projectName: "p",
      generatedAt: new Date(),
      cards: [
        { card: card({ id: "k", type: "kpi", title: "GMV", x: undefined, y: "value" }), data: { cardId: "k", columns: ["value"], rows: [[1234.5]], rowCount: 1, truncated: false, empty: false } },
        { card: card({ id: "t", type: "table", title: "明细" }), data: data("t") },
        { card: card({ id: "g", type: "line", title: "趋势" }), data: data("g") },
      ],
      echartsJs: ECHARTS_STUB,
    });
    expect(html).toContain('class="kpi"');
    expect(html).toContain("1,234.5");
    expect(html).toContain("<table>");
    expect(html).toContain('id="chart-g"');
  });

  it("单卡失败不拖垮整份快照，失败原因写进卡片", () => {
    const html = renderBoardSnapshot({
      projectName: "p",
      generatedAt: new Date(),
      cards: [
        { card: card({ id: "ok" }), data: data("ok") },
        { card: card({ id: "bad" }), error: "SQL 执行超时" },
      ],
      echartsJs: ECHARTS_STUB,
    });
    expect(html).toContain("SQL 执行超时");
    expect(html).toContain('id="chart-ok"');
  });

  it("卡片超过上限直接拒绝", () => {
    const cards = Array.from({ length: SNAPSHOT_MAX_CARDS + 1 }, (_, i) => ({
      card: card({ id: `c${i}` }),
      data: data(`c${i}`),
    }));
    expect(() => renderBoardSnapshot({ projectName: "p", generatedAt: new Date(), cards, echartsJs: ECHARTS_STUB }))
      .toThrowError(SnapshotError);
    try {
      renderBoardSnapshot({ projectName: "p", generatedAt: new Date(), cards, echartsJs: ECHARTS_STUB });
    } catch (err) {
      expect((err as SnapshotError).code).toBe("SNAPSHOT_TOO_MANY_CARDS");
    }
  });

  it("有图表卡但 ECharts 资源缺失 → ECHARTS_MISSING（不静默出空图）", () => {
    expect(() => renderBoardSnapshot({
      projectName: "p",
      generatedAt: new Date(),
      cards: [{ card: card(), data: data() }],
      echartsJs: "",
    })).toThrowError(/ECharts/);

    try {
      renderBoardSnapshot({ projectName: "p", generatedAt: new Date(), cards: [{ card: card(), data: data() }], echartsJs: "" });
    } catch (err) {
      expect((err as SnapshotError).code).toBe("ECHARTS_MISSING");
    }
  });

  it("没有图表卡时不需要 ECharts", () => {
    const html = renderBoardSnapshot({
      projectName: "p",
      generatedAt: new Date(),
      cards: [{ card: card({ type: "kpi", y: "value" }), data: { cardId: "c1", columns: ["value"], rows: [[1]], rowCount: 1, truncated: false, empty: false } }],
      echartsJs: "",
    });
    expect(html).not.toContain("echarts");
  });

  it("卡片标题 / 单元格里的 HTML 被转义", () => {
    const html = renderBoardSnapshot({
      projectName: "<script>alert(1)</script>",
      generatedAt: new Date(),
      cards: [{
        card: card({ title: "<img src=x onerror=alert(2)>" }),
        data: { cardId: "c1", columns: ["<b>day</b>"], rows: [["<svg onload=alert(3)>", 1]], rowCount: 1, truncated: false, empty: false },
      }],
      echartsJs: ECHARTS_STUB,
    });
    expect(html).not.toContain("<script>alert(1)");
    expect(html).not.toContain("<img src=x");
    expect(html).not.toContain("<svg onload");
  });

  it("提前闭合 </script> 的注入被拆开", () => {
    const html = renderBoardSnapshot({
      projectName: "p",
      generatedAt: new Date(),
      cards: [{ card: card(), data: data() }],
      echartsJs: "var x = '</script><script>alert(1)</script>';",
    });
    expect(html).toContain("<\\/script");
    expect(html).not.toContain("</script><script>alert(1)");
  });
});

describe("EX-3 落盘与回取", () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "pi-snapshot-"));
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("落在 reports/board-snapshots/，文件名带时间戳与随机后缀", () => {
    const saved = saveBoardSnapshot(projectDir, "<html><body>ok</body></html>", new Date(2026, 10, 27, 10, 30, 5));
    expect(saved.id).toMatch(/^board-20261127-103005-[0-9a-f]{6}$/);
    expect(saved.relativePath).toContain(join("reports", "board-snapshots"));
    expect(existsSync(saved.absolutePath)).toBe(true);
    expect(readFileSync(saved.absolutePath, "utf-8")).toContain("ok");
  });

  it("超过 8MB 拒绝落盘", () => {
    const huge = "x".repeat(8 * 1024 * 1024 + 10);
    try {
      saveBoardSnapshot(projectDir, huge);
      expect.unreachable("应当拒绝超大快照");
    } catch (err) {
      expect((err as SnapshotError).code).toBe("SNAPSHOT_TOO_LARGE");
    }
  });

  it("回取只认自己的命名：路径穿越 / 合法但不存在 都返回 null", () => {
    const saved = saveBoardSnapshot(projectDir, "<html>ok</html>");
    const found = readSnapshot(projectDir, saved.id);
    expect(found?.html).toContain("ok");

    expect(readSnapshot(projectDir, "../../etc/passwd")).toBeNull();
    expect(readSnapshot(projectDir, "board-20261127-103005-abcdef/../x")).toBeNull();
    expect(readSnapshot(projectDir, "index")).toBeNull();
    expect(readSnapshot(projectDir, "board-20261126-000000-aaaaaa")).toBeNull();
  });

  it("快照目录之外的同名文件读取不到", () => {
    // 放一个符合命名的文件在 reports/ 根（不是 board-snapshots/ 下）
    mkdirSync(join(projectDir, "reports"), { recursive: true });
    writeFileSync(join(projectDir, "reports", "board-20261127-103005-aaaaaa.html"), "outside", "utf-8");
    expect(readSnapshot(projectDir, "board-20261127-103005-aaaaaa")).toBeNull();
  });
});

// ===========================================================================
// 路由层：POST /api/dashboard/snapshot + GET /api/board/snapshots/:id
// ===========================================================================

async function callApp(
  app: express.Application,
  method: string,
  path: string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, "127.0.0.1", () => {
      const addr = server.address() as { port: number };
      const req = request({ hostname: "127.0.0.1", port: addr.port, path, method }, (res) => {
        let data = "";
        res.setEncoding("utf-8");
        res.on("data", (chunk: string) => { data += chunk; });
        res.on("end", () => {
          server.close();
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data });
        });
      });
      req.on("error", (err) => { server.close(); reject(err); });
      req.end();
    });
  });
}

describe("EX-3 快照路由", () => {
  let projectDir: string;
  let app: express.Application;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "pi-snapshot-route-"));
    // status=error 让 getDashboard 跳过 schema 指纹计算，避免拉起真实引擎
    writeFileSync(
      join(projectDir, "dashboard.json"),
      JSON.stringify({
        data: {
          generatedAt: "2026-11-27T00:00:00Z",
          status: "error",
          fingerprint: "x",
          cards: [{
            id: "card-1",
            title: "明细",
            rationale: "",
            type: "table",
            sql: "SELECT 1 AS v",
            x: "v",
            y: "v",
            limit: 100,
            updatedAt: "2026-11-27T00:00:00Z",
          }],
          rejected: [],
        },
        revision: 1,
        updatedAt: "2026-11-27T00:00:00Z",
        schemaVersion: 2,
      }),
      "utf-8",
    );

    const engine = {
      query: async () => ({
        columns: [{ name: "v", type: "INTEGER" }],
        rows: [[1]],
        totalRowCount: 1,
        returnedRowCount: 1,
        truncated: false,
      }),
    };

    app = express();
    app.use(express.json());
    app.use(createExploreRouter({ projectDir, cwd: projectDir, engine } as any));
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it("POST 生成快照 → 返回 id / 相对路径；GET 能取回同一份 HTML", async () => {
    const created = await callApp(app, "POST", "/api/dashboard/snapshot");
    expect(created.status).toBe(200);
    const payload = JSON.parse(created.body).data;
    expect(payload.id).toMatch(/^board-\d{8}-\d{6}-[0-9a-f]{6}$/);
    expect(payload.path).toContain(join("reports", "board-snapshots"));
    expect(payload.cardCount).toBe(1);
    expect(payload.failedCards).toEqual([]);
    // 返回的是相对 API_BASE 的路径：前端拼 `${API_BASE}${url}`，带上 /api 会变成 /api/api
    expect(payload.url).toBe(`/board/snapshots/${payload.id}`);

    const fetched = await callApp(app, "GET", `/api/board/snapshots/${payload.id}`);
    expect(fetched.status).toBe(200);
    expect(String(fetched.headers["content-type"])).toContain("text/html");
    expect(fetched.body).toContain("看板快照");
    expect(fetched.body).toContain("card-1");
  });

  it("看板没有卡片 → 400 DASHBOARD_EMPTY", async () => {
    writeFileSync(
      join(projectDir, "dashboard.json"),
      JSON.stringify({
        data: { generatedAt: "", status: "error", fingerprint: "x", cards: [], rejected: [] },
        revision: 2,
        updatedAt: "",
        schemaVersion: 2,
      }),
      "utf-8",
    );
    const res = await callApp(app, "POST", "/api/dashboard/snapshot");
    expect(res.status).toBe(400);
    expect(JSON.parse(res.body).error.code).toBe("DASHBOARD_EMPTY");
  });

  it("GET 不合法 / 不存在的 id → 404", async () => {
    const bad = await callApp(app, "GET", "/api/board/snapshots/..%2F..%2Fetc%2Fpasswd");
    expect(bad.status).toBe(404);
    const missing = await callApp(app, "GET", "/api/board/snapshots/board-20260101-000000-aaaaaa");
    expect(missing.status).toBe(404);
  });
});
