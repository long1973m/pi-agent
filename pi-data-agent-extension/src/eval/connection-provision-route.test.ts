/**
 * v0.26 P1-4 — POST /api/connections 路由
 *
 * 用 stub provisioner 覆盖「参数校验 / 错误码映射 / 成功响应结构」，
 * 不碰真实 MySQL；真实磁盘副作用由 connection-provision.test.ts 覆盖。
 */

import { describe, it, expect, vi } from "vitest";
import type { Request, Response } from "express";
import type { Router } from "express";

const provisionMock = vi.fn();

vi.mock("../dashboard/services/project-provisioner.js", async () => {
  const actual = await vi.importActual<typeof import("../dashboard/services/project-provisioner.js")>(
    "../dashboard/services/project-provisioner.js",
  );
  return {
    ...actual,
    provisionMysqlProject: (...args: unknown[]) => provisionMock(...args),
  };
});

const { createConnectionProvisionRouter } = await import("../dashboard/routes/connections.js");
const { ProvisionError } = await import("../dashboard/services/project-provisioner.js");

function makeRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res as unknown as Response & { statusCode: number; body: any };
}

async function invoke(router: Router, body: unknown): Promise<{ statusCode: number; body: any }> {
  const stack = (router as unknown as { stack: any[] }).stack;
  const layer = stack.find((l) => l.route?.path === "/api/connections" && l.route.methods?.post);
  if (!layer) throw new Error("POST /api/connections not mounted");
  const req = { method: "POST", path: "/api/connections", params: {}, query: {}, body, headers: {} } as unknown as Request;
  const res = makeRes();
  for (const entry of layer.route.stack) {
    await entry.handle(req, res, (err?: unknown) => {
      if (err) throw err;
    });
  }
  return { statusCode: res.statusCode, body: res.body };
}

const router = createConnectionProvisionRouter({ globalConfigDir: "/tmp/fake-config" });

describe("v0.26 POST /api/connections", () => {
  it("成功 → 201，project / endpoint / alias / tables / warnings 齐全", async () => {
    provisionMock.mockResolvedValueOnce({
      project: {
        id: "prj_x", name: "订单库", cwd: "/p", projectDir: "/p/.pi-data-agent",
        kind: "mysql", source: { dialect: "mysql", host: "10.0.0.5", port: 3306, database: "shop", user: "u" },
        createdAt: "2026-01-01T00:00:00.000Z", lastOpenedAt: "2026-01-01T00:00:00.000Z",
      },
      endpoint: "10.0.0.5:3306/shop",
      alias: "shop",
      tables: [{ name: "orders", columns: [{ name: "id", type: "INTEGER" }] }],
      warnings: ["首次连接已自动安装 mysql 扩展"],
    });

    const { statusCode, body } = await invoke(router, {
      name: "订单库", host: "10.0.0.5", port: 3306, user: "u", database: "shop",
      password: "s3cret-pass", allowHost: true, dialect: "mysql",
    });

    expect(statusCode).toBe(201);
    expect(body.data.project.id).toBe("prj_x");
    expect(body.data.project.pathExists).toBe(true);
    expect(body.data.alias).toBe("shop");
    expect(body.data.tables).toHaveLength(1);
    expect(body.data.warnings).toHaveLength(1);
    // 响应里不允许出现密码
    expect(JSON.stringify(body)).not.toContain("s3cret-pass");

    // 白名单字段被正确转交
    const passedInput = provisionMock.mock.calls.at(-1)?.[0];
    expect(passedInput).toMatchObject({ name: "订单库", host: "10.0.0.5", port: 3306, allowHost: true, dialect: "mysql" });
  });

  it.each([
    ["INVALID_CONNECTION_INPUT", 400],
    ["HOST_NOT_ALLOWED", 403],
    ["CONNECT_FAILED", 502],
    ["EXTENSION_UNAVAILABLE", 503],
    ["PROVISION_FAILED", 500],
  ] as const)("%s → %i", async (code, status) => {
    provisionMock.mockRejectedValueOnce(new ProvisionError(code, "boom"));
    const { statusCode, body } = await invoke(router, { name: "x" });
    expect(statusCode).toBe(status);
    expect(body.error.code).toBe(code);
  });

  it("HOST_NOT_ALLOWED 的 allowedHosts 在 error.details 下（统一响应结构）", async () => {
    provisionMock.mockRejectedValueOnce(
      new ProvisionError("HOST_NOT_ALLOWED", "not allowed", { allowedHosts: ["other:3306"] }),
    );
    const { statusCode, body } = await invoke(router, { name: "x" });
    expect(statusCode).toBe(403);
    expect(body.error.details.allowedHosts).toEqual(["other:3306"]);
    // details 不能再摊平到 error 顶层
    expect(body.error.allowedHosts).toBeUndefined();
  });

  it("缺字段的 missing 在 error.details.missing", async () => {
    provisionMock.mockRejectedValueOnce(
      new ProvisionError("INVALID_CONNECTION_INPUT", "缺少必填字段：name", { missing: ["name"] }),
    );
    const { statusCode, body } = await invoke(router, { name: "" });
    expect(statusCode).toBe(400);
    expect(body.error.details.missing).toEqual(["name"]);
    expect(body.error.missing).toBeUndefined();
  });

  it('port: "abc" 原样转成 NaN 交给供给器（不再静默回落 3306）', async () => {
    provisionMock.mockResolvedValueOnce({
      project: { id: "prj_z", name: "n", cwd: "/p", projectDir: "/p/.pi-data-agent", kind: "mysql" },
      endpoint: "h:3306/d", alias: "a", tables: [], warnings: [],
    });
    await invoke(router, {
      name: "n", host: "h", port: "abc", user: "u", database: "d", password: "p",
    });
    const passed = provisionMock.mock.calls.at(-1)?.[0];
    expect(Number.isNaN(passed.port)).toBe(true);
  });

  it("端口留空 → undefined，由供给器取默认端口", async () => {
    provisionMock.mockResolvedValueOnce({
      project: { id: "prj_w", name: "n", cwd: "/p", projectDir: "/p/.pi-data-agent", kind: "mysql" },
      endpoint: "h:3306/d", alias: "a", tables: [], warnings: [],
    });
    await invoke(router, { name: "n", host: "h", port: "", user: "u", database: "d", password: "p" });
    expect(provisionMock.mock.calls.at(-1)?.[0].port).toBeUndefined();
  });

  it("错误 details 里的字符串也过脱敏", async () => {
    provisionMock.mockRejectedValueOnce(
      new ProvisionError("CONNECT_FAILED", "boom", { raw: "password=s3cret-pass" }),
    );
    const { body } = await invoke(router, { name: "x" });
    expect(JSON.stringify(body)).not.toContain("s3cret-pass");
  });

  it("allowHost 缺省为 true（表单未提交该字段时按同意处理）", async () => {
    provisionMock.mockResolvedValueOnce({
      project: { id: "prj_y", name: "n", cwd: "/p", projectDir: "/p/.pi-data-agent", kind: "mysql" },
      endpoint: "h:3306/d", alias: "a", tables: [], warnings: [],
    });
    await invoke(router, { name: "n", host: "h", user: "u", database: "d", password: "p" });
    expect(provisionMock.mock.calls.at(-1)?.[0].allowHost).toBe(true);
  });

  it("非 ProvisionError 的异常统一 PROVISION_FAILED", async () => {
    provisionMock.mockRejectedValueOnce(new Error("unexpected"));
    const { statusCode, body } = await invoke(router, { name: "x" });
    expect(statusCode).toBe(500);
    expect(body.error.code).toBe("PROVISION_FAILED");
  });

  // 本文件其余用例都 stub 了供给器；这一条用真实供给器打通「输入校验 → 400」。
  // resetModules + doUnmock 只影响本测试里新 import 的路由，前面已创建的
  // router 仍持有上面的 mock 引用，因此必须放在文件最后一个。
  it('port: "abc" → 400 INVALID_CONNECTION_INPUT（真实供给器）', async () => {
    vi.resetModules();
    vi.doUnmock("../dashboard/services/project-provisioner.js");
    const { createConnectionProvisionRouter: realFactory } = await import(
      "../dashboard/routes/connections.js"
    );
    const realRouter = realFactory({ globalConfigDir: "/tmp/fake-config" });

    const { statusCode, body } = await invoke(realRouter, {
      name: "订单库", host: "10.0.0.5", port: "abc", user: "u", database: "shop", password: "p",
    });

    expect(statusCode).toBe(400);
    expect(body.error.code).toBe("INVALID_CONNECTION_INPUT");
    expect(body.error.details.port).toBeNaN();
  });
});
