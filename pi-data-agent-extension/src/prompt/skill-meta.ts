/**
 * v0.25 P0-3 — 技能元数据（SKILL.md frontmatter 的 requires + 正文行数）
 *
 * Pi 只把技能目录（name / description / location）注入上下文，`requires` 与正文行数
 * 只在检查器里展示。这里不引入 YAML 依赖：只解析 `requires:` 下面的 `- xxx` 列表
 * 或 `[a, b]` 行内数组。
 *
 * 读取失败一律静默降级为空数组——技能解析失败不应该影响注入本身。
 */

import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface SkillMeta {
  name: string;
  requires: string[];
  /** 去掉 frontmatter 后的正文行数 */
  bodyLines: number;
}

/** 包根下的 skills 目录（src/prompt 与 dist/prompt 都能回到包根） */
const DEFAULT_SKILLS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills");

let cache: SkillMeta[] | null = null;

/** 解析单个 SKILL.md；解析失败返回空 requires 与全文行数 */
export function parseSkillMeta(name: string, content: string): SkillMeta {
  const lines = content.split("\n");
  let headerEnd = -1;
  if (lines[0]?.trim() === "---") {
    for (let i = 1; i < lines.length; i++) {
      if (lines[i].trim() === "---") {
        headerEnd = i;
        break;
      }
    }
  }

  const requires: string[] = [];
  if (headerEnd > 0) {
    const frontmatter = lines.slice(1, headerEnd);
    let inRequires = false;
    for (const raw of frontmatter) {
      const line = raw.replace(/\s+$/, "");
      if (/^requires\s*:/.test(line)) {
        const inline = line.match(/^requires\s*:\s*\[(.*)\]\s*$/);
        if (inline) {
          for (const item of inline[1].split(",")) {
            const value = cleanValue(item);
            if (value) requires.push(value);
          }
          inRequires = false;
        } else {
          inRequires = true;
        }
        continue;
      }
      if (inRequires) {
        const item = line.match(/^\s*-\s*(.+)$/);
        if (item) {
          const value = cleanValue(item[1]);
          if (value) requires.push(value);
          continue;
        }
        if (line.trim() === "") continue;
        // 遇到下一个顶层字段，结束 requires 块
        if (/^[A-Za-z0-9_-]+\s*:/.test(line)) inRequires = false;
      }
    }
  }

  const bodyLines = headerEnd >= 0 ? Math.max(0, lines.length - headerEnd - 1) : lines.length;
  return { name, requires, bodyLines };
}

function cleanValue(raw: string): string {
  return raw.trim().replace(/^["']|["']$/g, "").trim();
}

/**
 * 读取 `<skillsDir>/*\/SKILL.md` 的元数据。
 *
 * 默认结果在进程内缓存；session_start 调用一次即可，assemble 直接复用。
 */
export async function loadSkillMeta(skillsDir: string = DEFAULT_SKILLS_DIR): Promise<SkillMeta[]> {
  if (cache) return cache;

  const metas: SkillMeta[] = [];
  let names: string[] = [];
  try {
    const entries = await readdir(skillsDir, { withFileTypes: true });
    names = entries.filter((e) => e.isDirectory()).map((e) => String(e.name));
  } catch {
    cache = metas;
    return metas;
  }

  for (const name of names) {
    const file = join(skillsDir, name, "SKILL.md");
    try {
      const content = await readFile(file, "utf-8");
      metas.push(parseSkillMeta(name, content));
    } catch {
      // 读不到就跳过；技能列表本身仍来自 Pi 的 systemPromptOptions
    }
  }

  cache = metas;
  return metas;
}

/** 清缓存（session_shutdown / 测试用） */
export function resetSkillMetaCache(): void {
  cache = null;
}
