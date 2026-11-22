/**
 * v0.27 P3 — 审计摘要 / 动态版本号（静态 + 单元）
 *
 * P3-1 版本号：/api/config 下发 package.json 的 version，前端不再写死。
 * P3-2 审计：connect_database 的 MySQL 分支补 user@host/database，且绝不拼密码。
 *
 * P3-3（表单别名预填）是纯交互，只有源码断言与浏览器验收，见 spec §11 A10。
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createHealthRouter } from "../dashboard/routes/health.js";
import { AuditLogManager } from "../audit-log.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const staticDir = join(root, "src", "dashboard", "static");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")) as { version: string };
const html = readFileSync(join(staticDir, "index.html"), "utf-8");
const appJs = readFileSync(join(staticDir, "app.js"), "utf-8");

interface Captured {
  status: number;
  body: any;
}

async function callRouter(
  router: ReturnType<typeof createHealthRouter>,
  path: string,
): Promise<Captured> {
  let status = 0;
  let body: any;
  let done: (() => void) | null = null;
  const p = new Promise<void>((r) => { done = r; });
  const req = { method: "GET", url: path, originalUrl: path, path, headers: {}, params: {}, query: {}, socket: { remoteAddress: "127.0.0.1" } } as any;
  const res = {
    status(c: number) { status = c; return this; },
    json(d: unknown) { body = d; status = status || 200; done?.(); return this; },
    setHeader() { return this; }, type() { return this; }, send() { done?.(); return this; },
  } as any;
  router(req, res, () => done?.());
  await Promise.race([p, new Promise((r) => setTimeout(r, 5000))]);
  return { status, body };
}

describe("P3-1 版本号动态下发", () => {
  it("/api/config 返回 package.json 里的真实版本", async () => {
    const { status, body } = await callRouter(createHealthRouter("tok"), "/api/config");
    expect(status).toBe(200);
    expect(body.data.version).toBe(pkg.version);
  });

  it("前端不再写死版本号：HTML 是空占位，app.js 填 res.data.version", () => {
    expect(html).toContain('id="app-version"');
    expect(html).not.toMatch(/class="version"[^>]*>v\d/);
    expect(appJs).toContain('getElementById("app-version")');
    expect(appJs).toContain("res.data.version");
  });
});

describe("P3-2 审计摘要（connect_database）", () => {
  /** 走真实 recordStart/recordEnd 管线，断言落盘的 summary 而不是私有函数 */
  function recordConnect(dir: string, args: Record<string, unknown>, isError = false): string {
    const logger = new AuditLogManager(dir);
    logger.recordStart("tc_v027", "connect_database", args);
    logger.recordEnd({ toolCallId: "tc_v027", result: isError ? undefined : {}, isError });
    return readFileSync(join(dir, "audit.log"), "utf-8");
  }

  it("MySQL 连接记录 user@host/database", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v027-audit-"));
    try {
      const line = recordConnect(dir, { db_type: "mysql", host: "10.0.0.5", database: "shop", user: "readonly" });
      expect(line).toContain("connect_database: mysql readonly@10.0.0.5/shop");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sqlite 分支保持原样（db_type — file_path）", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v027-audit-"));
    try {
      const line = recordConnect(dir, { db_type: "sqlite", file_path: "/tmp/a.db" });
      expect(line).toContain("connect_database: sqlite — /tmp/a.db — success");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("没有 user 时不留多余 @", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v027-audit-"));
    try {
      const line = recordConnect(dir, { db_type: "mysql", host: "h", database: "d" }, true);
      expect(line).toContain("connect_database: mysql h/d — error");
      expect(line).not.toContain("@h");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("即使有人往 args 里塞 password 也绝不落盘", async () => {
    const dir = mkdtempSync(join(tmpdir(), "v027-audit-"));
    try {
      const line = recordConnect(dir, { db_type: "mysql", host: "h", database: "d", user: "u", password: "S3CRET" });
      expect(line).not.toContain("S3CRET");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("P3-3 表单别名预填（静态检查）", () => {
  it("别名跟随库名 slug，用户改过就不再覆盖", () => {
    expect(appJs).toContain("slugifyAlias");
    expect(appJs).toContain("aliasDirty");
    expect(appJs).toContain("别名会作为表名前缀");
  });
});
