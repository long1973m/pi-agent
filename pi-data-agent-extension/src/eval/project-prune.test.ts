/**
 * v0.26 P0 — 项目注册表清理与备份
 *
 * 覆盖执行说明 §4 P0-4：
 * - pruneDead 只移除 cwd 不存在的记录，excludeIds 永不移除
 * - backupSnapshot 内容与主文件一致，连续多次只保留最近 3 份
 *
 * 所有路径在 mkdtemp 沙箱里，不触碰真实 ~/.config/pi-data-agent。
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { ProjectRegistry, makeProjectId } from "../dashboard/services/project-registry.js";

const dirs: string[] = [];

function makeSandbox(): { globalConfigDir: string; root: string } {
  const root = mkdtempSync(join(tmpdir(), "pi-prune-"));
  dirs.push(root);
  const globalConfigDir = join(root, "config");
  mkdirSync(globalConfigDir, { recursive: true });
  return { globalConfigDir, root };
}

/** 造一个真实存在的项目目录，返回它的 cwd */
function makeLiveCwd(root: string, name: string): string {
  const cwd = join(root, name);
  mkdirSync(join(cwd, ".pi-data-agent"), { recursive: true });
  return cwd;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

let sandbox: { globalConfigDir: string; root: string };
beforeEach(() => {
  sandbox = makeSandbox();
});

describe("v0.26 ProjectRegistry.pruneDead", () => {
  it("只移除 cwd 不存在的记录，存活的保留", () => {
    const { root, globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);

    const live1 = registry.upsert({ projectDir: join(makeLiveCwd(root, "a"), ".pi-data-agent"), cwd: join(root, "a") });
    const live2 = registry.upsert({ projectDir: join(makeLiveCwd(root, "b"), ".pi-data-agent"), cwd: join(root, "b") });
    const live3 = registry.upsert({ projectDir: join(makeLiveCwd(root, "c"), ".pi-data-agent"), cwd: join(root, "c") });
    const dead1 = registry.upsert({ projectDir: join(root, "gone-1", ".pi-data-agent"), cwd: join(root, "gone-1") });
    const dead2 = registry.upsert({ projectDir: join(root, "gone-2", ".pi-data-agent"), cwd: join(root, "gone-2") });

    const result = registry.pruneDead([]);

    expect(result.removed.sort()).toEqual([dead1.id, dead2.id].sort());
    expect(result.kept).toBe(3);
    const remaining = registry.list().map((p) => p.id).sort();
    expect(remaining).toEqual([live1.id, live2.id, live3.id].sort());
  });

  it("excludeIds 里的死条目也保留（活跃项目目录没了也不能丢上下文）", () => {
    const { root, globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    const dead = registry.upsert({ projectDir: join(root, "gone", ".pi-data-agent"), cwd: join(root, "gone") });
    const dead2 = registry.upsert({ projectDir: join(root, "gone-2", ".pi-data-agent"), cwd: join(root, "gone-2") });

    const result = registry.pruneDead([dead.id]);

    expect(result.removed).toEqual([dead2.id]);
    expect(registry.get(dead.id)).not.toBeNull();
  });

  it("没有死条目时不写盘（revision 不变）", () => {
    const { root, globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    registry.upsert({ projectDir: join(makeLiveCwd(root, "a"), ".pi-data-agent"), cwd: join(root, "a") });
    const before = registry.revision();

    const result = registry.pruneDead([]);

    expect(result.removed).toEqual([]);
    expect(registry.revision()).toBe(before);
  });

  it("一次写盘：333 条脏数据也只产生一次 revision 递增", () => {
    const { root, globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    for (let i = 0; i < 30; i++) {
      registry.upsert({ projectDir: join(root, `dead-${i}`, ".pi-data-agent"), cwd: join(root, `dead-${i}`) });
    }
    const before = registry.revision();

    const result = registry.pruneDead([]);

    expect(result.removed).toHaveLength(30);
    expect(registry.revision()).toBe(before + 1);
  });
});

describe("v0.26 ProjectRegistry.backupSnapshot", () => {
  it("备份文件存在且内容与主文件一致", () => {
    const { root, globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    registry.upsert({ projectDir: join(makeLiveCwd(root, "a"), ".pi-data-agent"), cwd: join(root, "a") });

    const backup = registry.backupSnapshot("pre-prune");
    const mainPath = join(globalConfigDir, "projects.json");

    expect(backup).not.toBe("");
    expect(existsSync(backup)).toBe(true);
    expect(readFileSync(backup, "utf-8")).toBe(readFileSync(mainPath, "utf-8"));
  });

  it("连续 4 次只保留最近 3 份备份", async () => {
    const { root, globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    registry.upsert({ projectDir: join(makeLiveCwd(root, "a"), ".pi-data-agent"), cwd: join(root, "a") });

    const paths: string[] = [];
    for (let i = 0; i < 4; i++) {
      paths.push(registry.backupSnapshot("pre-prune"));
      // ISO 时间戳精度是毫秒，同毫秒会生成同名文件覆盖；隔开一点保证顺序
      await new Promise((r) => setTimeout(r, 5));
    }

    const backups = readdirSync(globalConfigDir).filter((f) => f.startsWith("projects.json.pre-prune-"));
    expect(backups).toHaveLength(3);
    // 最早的被删掉，最新三份在
    expect(existsSync(paths[0])).toBe(false);
    expect(paths.slice(1).every((p) => existsSync(p))).toBe(true);
  });

  it("主文件不存在时不制造空备份", () => {
    const { globalConfigDir } = sandbox;
    const registry = new ProjectRegistry(globalConfigDir);
    expect(registry.backupSnapshot("pre-prune")).toBe("");
    expect(readdirSync(globalConfigDir)).toEqual([]);
  });
});

describe("v0.26 makeProjectId 稳定性", () => {
  it("同一目录多次生成同一 id（清理后可重建）", () => {
    const { root } = sandbox;
    const dir = join(root, "x", ".pi-data-agent");
    expect(makeProjectId(dir)).toBe(makeProjectId(dir));
  });
});
