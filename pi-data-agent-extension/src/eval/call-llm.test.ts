/**
 * v0.20 修复 — LLM API 地址拼接
 *
 * Pi 的 models.json 里 baseUrl 有两种形态（带 /v1 与不带），
 * 之前无条件拼 /v1 会在带 /v1 的 provider 上 404（自动探索依赖此路径）。
 */

import { describe, it, expect } from "vitest";
import { resolveApiUrl } from "../llm/call-llm.js";

describe("resolveApiUrl", () => {
  it("baseUrl 不带版本前缀时补 /v1", () => {
    expect(resolveApiUrl("https://api.example.com", false)).toBe("https://api.example.com/v1/chat/completions");
    expect(resolveApiUrl("https://api.example.com/", false)).toBe("https://api.example.com/v1/chat/completions");
  });

  it("baseUrl 已带 /v1 时不再重复", () => {
    expect(resolveApiUrl("http://127.0.0.1:3425/v1", false)).toBe("http://127.0.0.1:3425/v1/chat/completions");
    expect(resolveApiUrl("http://127.0.0.1:3425/v1/", false)).toBe("http://127.0.0.1:3425/v1/chat/completions");
  });

  it("Anthropic 使用 /messages 路径", () => {
    expect(resolveApiUrl("https://api.anthropic.com", true)).toBe("https://api.anthropic.com/v1/messages");
    expect(resolveApiUrl("https://api.anthropic.com/v1", true)).toBe("https://api.anthropic.com/v1/messages");
  });
});
