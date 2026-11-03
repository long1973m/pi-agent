/**
 * v0.21 M1 回归：持久化一致性 / 跨项目隔离 / 引擎池释放
 *
 * 覆盖交接文档 §4.3：
 * - P0-3：主文件缺失/损坏恢复、schemaVersion、跨 writer 并发、字典与查询记忆合并、
 *         report manifest / project registry 损坏不丢旧数据、global 字典只收用户确认条目
 * - P0-1：缓存 key 带项目、字典删除按项目、连接视图按选中项目
 * - P0-2：withProjectEngine 正常/异常都 release
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  RevisionedStore,
  RevisionConflictError,
  AtomicStoreError,
  CURRENT_SCHEMA_VERSION,
} from "../store/revisioned-store.js";
import { PersistenceManager } from "../persistence.js";
import { DictionaryStore } from "../dashboard/services/dictionary-store.js";
import { QueryMemoryStore } from "../dashboard/services/query-memory-store.js";
import { ReportIndexService } from "../dashboard/services/report-index.js";
import { ProjectRegistry, makeProjectId } from "../dashboard/services/project-registry.js";
import { ProjectEnginePool, withProjectEngine } from "../dashboard/services/project-scope.js";
import { DataDictionaryManager } from "../hooks/data-dictionary.js";
import { DuckDBEngine } from "../engine/duckdb.js";
import type { DataDictionaryEntry } from "../types.js";
import { cacheTesting } from "../dashboard/routes/datasets.js";
import { buildConnectionsView } from "../dashboard/routes/connections.js";

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "v021-m1-"));
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

const now = () => new Date().toISOString();

function dictEntry(
  table: string,
  status: "ai-guessed" | "user-confirmed" = "ai-guessed",
): DataDictionaryEntry {
  return {
    tableName: table,
    columns: [
      { name: "amount", type: "DOUBLE", inferredMeaning: "金额", status },
    ],
    generatedAt: now(),
    status: status === "ai-guessed" ? "ai-guessed" : "validated",
  };
}

function written(data: unknown, revision: number, schemaVersion = CURRENT_SCHEMA_VERSION): string {
  return JSON.stringify({ data, revision, updatedAt: now(), schemaVersion }, null, 2);
}

// ============================================================================
// P0-3 持久化
// ============================================================================

describe("P0-3 RevisionedStore 恢复与并发", () => {
  it("主文件缺失时从 .bak 恢复并复原主文件", () => {
    const file = join(tmp, "state.json");
    writeFileSync(`${file}.bak`, written(["from-bak"], 3), "utf-8");

    const store = new RevisionedStore<string[]>(file);
    const read = store.read();

    expect(read?.data).toEqual(["from-bak"]);
    expect(read?.revision).toBe(3);
    expect(existsSync(file)).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf-8")).data).toEqual(["from-bak"]);
  });

  it("主文件损坏时隔离为 *.corrupt-* 并从 .bak 恢复", () => {
    const file = join(tmp, "state.json");
    writeFileSync(file, "{ broken json", "utf-8");
    writeFileSync(`${file}.bak`, written({ ok: true }, 2), "utf-8");

    const store = new RevisionedStore<{ ok: boolean }>(file);
    expect(store.read()?.data).toEqual({ ok: true });

    const corrupt = readdirSync(tmp).filter((f) => f.includes(".corrupt-"));
    expect(corrupt.length).toBe(1);
    expect(JSON.parse(readFileSync(file, "utf-8")).data).toEqual({ ok: true });
  });

  it("写入带 schemaVersion，且未知高版本拒绝写入", () => {
    const file = join(tmp, "state.json");
    const store = new RevisionedStore<string[]>(file);
    store.write(["a"], -1, "test");

    const raw = JSON.parse(readFileSync(file, "utf-8"));
    expect(raw.schemaVersion).toBe(CURRENT_SCHEMA_VERSION);

    writeFileSync(
      file,
      JSON.stringify({ data: ["future"], revision: 9, updatedAt: now(), schemaVersion: 99 }),
      "utf-8",
    );
    const future = new RevisionedStore<string[]>(file);
    expect(() => future.write(["x"], -1, "test")).toThrow(AtomicStoreError);
  });

  it("两个 writer 顺序写入不丢更新；陈旧 expectedRevision 冲突", () => {
    const file = join(tmp, "state.json");
    const a = new RevisionedStore<string[]>(file);
    const b = new RevisionedStore<string[]>(file);

    a.write(["one"], -1, "a");
    // b 是后构造的独立实例，写前会重新读盘，不应把 revision 写回 2
    const second = b.write(["two"], -1, "b");
    expect(second.revision).toBe(2);

    expect(() => b.write(["stale"], 1, "b")).toThrow(RevisionConflictError);
    expect(a.read()?.data).toEqual(["two"]);
  });

  it("兼容裸数组与旧 {entries} 格式", () => {
    const arrayFile = join(tmp, "array.json");
    writeFileSync(arrayFile, JSON.stringify([{ id: "x" }]), "utf-8");
    expect(new RevisionedStore<Array<{ id: string }>>(arrayFile).read()?.data).toEqual([{ id: "x" }]);

    const legacyMemory = join(tmp, "memory.json");
    writeFileSync(legacyMemory, JSON.stringify({ maxEntries: 3, entries: [{ id: "q" }] }), "utf-8");
    const read = new RevisionedStore<{ maxEntries: number; entries: Array<{ id: string }> }>(
      legacyMemory,
    ).read();
    expect(read?.data.maxEntries).toBe(3);
    expect(read?.data.entries[0].id).toBe("q");
  });
});

describe("P0-3 字典与会话合并", () => {
  it("会话期间 Dashboard 改字典，Agent 用陈旧缓存保存后改动仍在", () => {
    const global = join(tmp, "global");
    const project = join(tmp, "project", ".pi-data-agent");
    const agent = new PersistenceManager(global, project);
    agent.saveDataDictionary([dictEntry("orders")], "project", { merge: true });

    // Agent 在会话开始加载（此时是 ai-guessed）
    const memory = agent.loadDataDictionary("project")!;

    // 用户在 Dashboard 修正字段
    const dash = new DictionaryStore(project);
    const cur = dash.read()!;
    dash.updateColumn("orders", "amount", { userMeaning: "支付金额" }, cur.revision);

    // 会话结束，Agent 用陈旧内存整份保存
    agent.saveDataDictionary(memory, "project", { merge: true });

    const col = new DictionaryStore(project).read()!.data[0].columns[0];
    expect(col.status).toBe("user-corrected");
    expect(col.userMeaning).toBe("支付金额");
  });

  it("查询记忆：Dashboard 的 pinned/status 不被 Agent 覆盖", () => {
    const project = join(tmp, "p", ".pi-data-agent");
    const pm = new PersistenceManager(join(tmp, "global"), project);
    const base = {
      maxEntries: 10,
      entries: [
        {
          id: "q1",
          naturalLanguageQuery: "查销售",
          sql: "SELECT 1",
          datasetFingerprint: "f",
          timestamp: now(),
          useCount: 1,
          success: true,
        },
      ],
    };
    pm.saveQueryMemory(base, "project", { merge: true });
    const stale = pm.loadQueryMemory("project")!;

    const dash = new QueryMemoryStore(project);
    const cur = dash.read()!;
    cur.data.entries[0].pinned = true;
    cur.data.entries[0].status = "archived";
    dash.write(cur.data, cur.revision);

    pm.saveQueryMemory(stale, "project", { merge: true });

    const after = new QueryMemoryStore(project).read()!.data.entries[0];
    expect(after.pinned).toBe(true);
    expect(after.status).toBe("archived");
  });

  it("查询记忆：容量淘汰不被磁盘旧条目撤销，但用户固定项保留", () => {
    const project = join(tmp, "p2", ".pi-data-agent");
    const pm = new PersistenceManager(join(tmp, "global2"), project);
    const entry = (id: string) => ({
      id,
      naturalLanguageQuery: `问 ${id}`,
      sql: `SELECT '${id}'`,
      datasetFingerprint: "f",
      timestamp: now(),
      useCount: 1,
      success: true,
    });
    pm.saveQueryMemory(
      { maxEntries: 10, entries: [entry("q1"), entry("q2"), entry("q3")] },
      "project",
      { merge: true },
    );

    // 会话侧容量闸之后只剩 q1（q2/q3 被淘汰）
    const agentMemory = { maxEntries: 10, entries: [entry("q1")] };

    // 用户在 Dashboard 固定 q2
    const dash = new QueryMemoryStore(project);
    const cur = dash.read()!;
    cur.data.entries.find((e) => e.id === "q2")!.pinned = true;
    dash.write(cur.data, cur.revision);

    pm.saveQueryMemory(agentMemory, "project", { merge: true });

    const ids = new QueryMemoryStore(project).read()!.data.entries.map((e) => e.id).sort();
    expect(ids).toEqual(["q1", "q2"]);
  });

  it("global 字典只收用户确认/修正过的条目，并带 sourceProject", async () => {
    const global = join(tmp, "global");
    const project = join(tmp, "p", ".pi-data-agent");
    const engine = new DuckDBEngine({
      dbPath: join(project, "session.duckdb"),
      previewLimit: 10,
      outputDir: join(project, "output"),
    });
    await engine.init();
    try {
      await engine.exec("CREATE TABLE orders (amount DOUBLE)");
      const pm = new PersistenceManager(global, project);
      const manager = new DataDictionaryManager(pm);

      await manager.ensureDictionary("orders", engine);
      // 纯 AI 推断不应写 global
      expect(existsSync(join(global, "data-dictionary.json"))).toBe(false);

      manager.confirmAllColumns("orders");
      const globalData = JSON.parse(
        readFileSync(join(global, "data-dictionary.json"), "utf-8"),
      ).data as DataDictionaryEntry[];
      expect(globalData).toHaveLength(1);
      expect(globalData[0].tableName).toBe("orders");
      expect(globalData[0].sourceProject).toBe(project);
    } finally {
      await engine.close();
    }
  });
});

describe("P0-3 索引文件损坏不丢旧数据", () => {
  it("report manifest 损坏时从 HTML 重建，旧报告仍在索引里", () => {
    const projectDir = join(tmp, "reports-project");
    const reportsDir = join(projectDir, "reports");
    mkdirSync(reportsDir, { recursive: true });

    const legacyFile = "session-legacy-1700000000000.html";
    writeFileSync(
      join(reportsDir, legacyFile),
      `<html><head><title>旧报告</title><meta name="summary" content="历史摘要"><meta name="generated-at" content="2026-01-01T00:00:00Z"></head></html>`,
      "utf-8",
    );
    writeFileSync(join(reportsDir, "manifest.json"), "{ not json", "utf-8");

    const svc = new ReportIndexService(projectDir);
    const before = svc.list({});
    expect(before.items.some((r) => r.file === legacyFile)).toBe(true);

    svc.addReport({
      id: "analysis-new",
      type: "analysis",
      title: "新报告",
      summary: "新",
      file: "analysis-new.html",
      datasets: ["orders"],
      charts: [],
    });

    const manifest = JSON.parse(readFileSync(join(reportsDir, "manifest.json"), "utf-8"));
    expect(manifest.reports.some((r: { file: string }) => r.file === legacyFile)).toBe(true);
    expect(manifest.reports.some((r: { id: string }) => r.id === "analysis-new")).toBe(true);
    expect(manifest.reports.find((r: { id: string }) => r.id === "analysis-new").evidencePath).toBeUndefined();
  });

  it("项目注册表损坏时从 .bak 恢复旧项目", () => {
    const global = join(tmp, "global");
    const registry = new ProjectRegistry(global);
    const a = join(tmp, "a", ".pi-data-agent");
    const b = join(tmp, "b", ".pi-data-agent");
    registry.upsert({ projectDir: a, cwd: join(tmp, "a"), name: "A" });
    registry.upsert({ projectDir: b, cwd: join(tmp, "b"), name: "B" });
    expect(registry.list()).toHaveLength(2);

    // 模拟“主文件损坏、备份完好”
    const file = join(global, "projects.json");
    writeFileSync(`${file}.bak`, readFileSync(file, "utf-8"), "utf-8");
    writeFileSync(file, "{ broken", "utf-8");

    const recovered = new ProjectRegistry(global);
    expect(recovered.list()).toHaveLength(2);
    expect(recovered.get(makeProjectId(a))?.name).toBe("A");
  });
});

// ============================================================================
// P0-1 跨项目隔离
// ============================================================================

describe("P0-1 跨项目隔离", () => {
  it("同名表在两个项目下的缓存 key 不同，失效只影响目标项目", () => {
    const keyA = cacheTesting.getCacheKey("prj_a", "preview", "orders", { table: "orders", rows: 50 });
    const keyB = cacheTesting.getCacheKey("prj_b", "preview", "orders", { table: "orders", rows: 50 });
    expect(keyA).not.toBe(keyB);

    cacheTesting.set(keyA, { rows: [["A"]] });
    cacheTesting.set(keyB, { rows: [["B"]] });

    expect(cacheTesting.invalidateTableCache("prj_a", "orders")).toBe(1);
    expect(cacheTesting.get(keyA)).toBeNull();
    expect(cacheTesting.get(keyB)).toEqual({ rows: [["B"]] });
  });

  it("按项目删除字典不波及另一个项目", () => {
    const projectA = join(tmp, "a", ".pi-data-agent");
    const projectB = join(tmp, "b", ".pi-data-agent");
    const pmA = new PersistenceManager(join(tmp, "global"), projectA);
    const pmB = new PersistenceManager(join(tmp, "global"), projectB);
    pmA.saveDataDictionary([dictEntry("orders")], "project");
    pmB.saveDataDictionary([dictEntry("orders")], "project");

    expect(new DictionaryStore(projectA).remove("orders")).toBe(true);
    expect(new DictionaryStore(projectA).read()?.data).toHaveLength(0);
    expect(new DictionaryStore(projectB).read()?.data).toHaveLength(1);
  });

  it("连接视图按选中项目解析，非活跃项目不展示活跃项目的连接", () => {
    const activeCwd = join(tmp, "active");
    const otherCwd = join(tmp, "other");
    mkdirSync(activeCwd, { recursive: true });
    mkdirSync(otherCwd, { recursive: true });

    const fallback = buildConnectionsView(undefined, activeCwd);
    expect(fallback.isActive).toBe(true);
    expect(fallback.projectId).toBeNull();

    const other = buildConnectionsView(
      {
        project: {
          id: "prj_other",
          name: "Other",
          projectDir: join(otherCwd, ".pi-data-agent"),
          cwd: otherCwd,
          kind: "local",
          createdAt: "",
          lastOpenedAt: "",
        },
        projectDir: join(otherCwd, ".pi-data-agent"),
        cwd: otherCwd,
        uploadsDir: join(otherCwd, ".pi-data-agent", "uploads"),
        engine: null,
        isActive: false,
      },
      activeCwd,
    );
    expect(other.isActive).toBe(false);
    expect(other.projectId).toBe("prj_other");
    expect(other.connections).toEqual([]);
  });
});

// ============================================================================
// P0-2 引擎池释放
// ============================================================================

describe("P0-2 withProjectEngine 释放", () => {
  it("正常返回后 release 一次", async () => {
    let released = 0;
    const pool = {
      acquire: async () => ({ engine: null, degraded: "missing" as const }),
      release: () => { released++; },
    } as unknown as ProjectEnginePool;

    const result = await withProjectEngine(pool, { id: "prj_x" } as never, async (acq) => acq.degraded);
    expect(result).toBe("missing");
    expect(released).toBe(1);
  });

  it("回调抛错时仍 release，并向上传播错误", async () => {
    let released = 0;
    const pool = {
      acquire: async () => ({ engine: null }),
      release: () => { released++; },
    } as unknown as ProjectEnginePool;

    await expect(
      withProjectEngine(pool, { id: "prj_x" } as never, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(released).toBe(1);
  });

  it("真实池：请求结束后 inUse 归零", async () => {
    const cwd = join(tmp, "proj");
    const projectDir = join(cwd, ".pi-data-agent");
    const engine = new DuckDBEngine({
      dbPath: join(projectDir, "session.duckdb"),
      previewLimit: 10,
      outputDir: join(projectDir, "output"),
    });
    await engine.init();
    await engine.exec("CREATE TABLE t(x INT)");
    await engine.close();

    const project = {
      id: makeProjectId(projectDir),
      name: "P",
      projectDir,
      cwd,
      kind: "local" as const,
      createdAt: "",
      lastOpenedAt: "",
    };
    const pool = new ProjectEnginePool("prj_active_elsewhere", null);
    try {
      await withProjectEngine(pool, project, async (acq) => {
        expect(acq.engine).not.toBeNull();
        expect(pool.inUseCount(project.id)).toBe(1);
      });
      expect(pool.inUseCount(project.id)).toBe(0);
    } finally {
      await pool.dispose();
    }
  });
});
