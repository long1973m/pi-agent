/**
 * v0.27 P1 — 数据页前端结构（**静态源码检查，不覆盖真实交互**）
 *
 * 只断言源码里的关键结构：远程表走 catalog 查询参数、路径仍是裸表名、
 * 行数 null 显示 `—`、远程表不渲染删除按钮。真实点击行为见 spec §11 A9
 * 的浏览器验收，不要把这个文件当成行为测试。
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const staticDir = join(dirname(fileURLToPath(import.meta.url)), "..", "dashboard", "static");
const appJs = readFileSync(join(staticDir, "app.js"), "utf-8");
const css = readFileSync(join(staticDir, "style.css"), "utf-8");

// 模块边界用「下一个顶层 const」而不是某个辅助函数——辅助函数可能定义在模块之前
const datasetsBlock = appJs.slice(
  appJs.indexOf("const DatasetsModule = {"),
  appJs.indexOf("const SqlHistoryModule = {"),
);

describe("v0.27 数据页远程表（静态检查）", () => {
  it("catalog/schema 走查询参数，路径里只有裸表名", () => {
    expect(datasetsBlock).toContain("queryOf(dataset)");
    expect(datasetsBlock).toContain("new URLSearchParams({ catalog: dataset.catalog })");
    // 远程表必须拆出裸表名再进路径（路径正则不接受点号，D-5）
    expect(datasetsBlock).toContain('String(meta.name).split(".").pop()');
    expect(datasetsBlock).toContain("/preview${q}${sep}rows=");
    expect(datasetsBlock).toContain("/stats${q}${sep}mode=auto");
    expect(datasetsBlock).toContain("/profile${q}`");
  });

  it("rowCount 为 null 时显示 —，而不是 0 / ?", () => {
    expect(datasetsBlock).toContain('d.rowCount == null ? "—"');
    expect(datasetsBlock).toContain('meta.rowCount == null ? "—"');
  });

  it("远程项带徽标，且不渲染删除按钮（只读）", () => {
    expect(datasetsBlock).toContain("master-item-name--qualified");
    expect(datasetsBlock).toContain("kind-mysql\">远程");
    expect(datasetsBlock).toContain("只读 · 远程库");
    expect(datasetsBlock).toContain("meta.remote");
    // deleteCurrent 里再加一道，防止控制台直接调用
    expect(datasetsBlock).toContain("远程库表只读，不能删除");
  });

  it("限定名允许换行，不被省略号截断", () => {
    expect(css).toMatch(/\.master-item-name--qualified \{[\s\S]{0,120}white-space: normal/);
    expect(css).toMatch(/\.master-item-name--qualified \{[\s\S]{0,160}overflow-wrap: anywhere/);
  });

  it("切项目时 currentMeta 与其它数据页缓存一起清空", () => {
    expect(appJs).toMatch(
      /DatasetsModule\.currentTableName = null;\s*\n\s*DatasetsModule\.currentProfile = null;\s*\n\s*DatasetsModule\.currentMeta = null;/,
    );
  });

  it("远程表名不再拼进内联 onclick，改用 data-table", () => {
    expect(appJs).toContain('onclick="DatasetsModule.onPick(this.dataset.table)"');
    expect(appJs).not.toMatch(/DatasetsModule\.onPick\('/);
  });

  it("预览行数未知（-1）显示「总数未知」，不打印假的精确数", () => {
    expect(appJs).toContain('totalRowCount < 0 ? "总数未知"');
  });
});
