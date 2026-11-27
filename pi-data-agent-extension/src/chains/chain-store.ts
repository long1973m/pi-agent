/**
 * v0.32 CT-3 — 分析链存储
 *
 * 一句话：把「一问 → 一查 → 一看」钉成一条可回放的链子，链上的每一步都带着
 * **钉住那一刻**的答案卡快照，不会被后续查询覆盖。
 *
 * 三条约束：
 * 1. **快照不可变**：入链时对卡片做深拷贝，之后模型再怎么查都改不动已钉的那一步。
 * 2. **有界**：每项目 50 条链、每链 50 步（超了明确报错，不静默丢弃）。
 * 3. **草稿确定性**：`renderChainMarkdown` 只做模板拼装，不调 LLM——同一份数据
 *    任何时候导出都是同一段文字。
 *
 * 落盘：`<projectConfigDir>/chains/index.json`，走 RevisionedStore 原子写。
 */

import { join } from "node:path";

import { RevisionedStore, type RevisionedData } from "../store/revisioned-store.js";
import type { AnswerCard } from "../trust/answer-card.js";

/** 每项目最多链数 */
export const MAX_CHAINS = 50;

/** 每链最多步数 */
export const MAX_CHAIN_ITEMS = 50;

const MAX_TITLE_CHARS = 120;
const MAX_QUESTION_CHARS = 2000;
const MAX_SQL_CHARS = 20_000;
const MAX_NOTE_CHARS = 2000;

export interface ChainItem {
  id: string;
  /** 入链时间（ISO） */
  at: string;
  /** 用户当时的问题 */
  question?: string;
  sql?: string;
  /** 钉住那一刻的答案卡快照（深拷贝，不再变化） */
  card?: AnswerCard;
  note?: string;
}

export interface Chain {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  items: ChainItem[];
}

export interface ChainIndex {
  chains: Chain[];
}

export class ChainNotFoundError extends Error {
  readonly code = "CHAIN_NOT_FOUND";
  constructor(message = "分析链不存在") {
    super(message);
    this.name = "ChainNotFoundError";
  }
}

export class ChainInvalidError extends Error {
  readonly code = "CHAIN_INVALID";
  constructor(message: string) {
    super(message);
    this.name = "ChainInvalidError";
  }
}

export class ChainLimitError extends Error {
  readonly code = "CHAIN_LIMIT";
  constructor(message: string) {
    super(message);
    this.name = "ChainLimitError";
  }
}

export interface ChainItemInput {
  question?: unknown;
  sql?: unknown;
  card?: unknown;
  note?: unknown;
}

/** 字符串字段：截断 + 去空白；非字符串一律忽略（不猜） */
function readText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

/** 深拷贝卡片：这道边界保证「钉住的步骤」不会被后续内存修改影响 */
function snapshotCard(value: unknown): AnswerCard | undefined {
  if (!value || typeof value !== "object") return undefined;
  const card = value as Partial<AnswerCard>;
  if (card.cardVersion !== 1 || typeof card.sql !== "string") return undefined;
  try {
    return JSON.parse(JSON.stringify(card)) as AnswerCard;
  } catch {
    return undefined;
  }
}

export class ChainStore {
  private readonly store: RevisionedStore<ChainIndex>;

  constructor(projectDir: string) {
    this.store = new RevisionedStore<ChainIndex>(join(projectDir, "chains", "index.json"));
  }

  private read(): { data: ChainIndex; revision: number } {
    const disk = this.store.read();
    const data = disk?.data;
    if (!data || !Array.isArray(data.chains)) return { data: { chains: [] }, revision: disk?.revision ?? 0 };
    return { data: { chains: data.chains.filter(isChainShaped) }, revision: disk.revision };
  }

  private write(
    next: ChainIndex,
    expectedRevision: number,
    target: string,
    before?: string,
  ): RevisionedData<ChainIndex> {
    return this.store.write(next, expectedRevision, target, before);
  }

  revision(): number {
    return this.store.getRevision();
  }

  list(): { chains: Chain[]; revision: number } {
    const { data, revision } = this.read();
    return { chains: data.chains, revision };
  }

  get(id: string): Chain | undefined {
    return this.read().data.chains.find((c) => c.id === id);
  }

  create(title: unknown, expectedRevision = -1): { chain: Chain; revision: number } {
    const name = readText(title, MAX_TITLE_CHARS);
    if (!name) throw new ChainInvalidError("分析链标题不能为空");

    const { data, revision } = this.read();
    if (data.chains.length >= MAX_CHAINS) {
      throw new ChainLimitError(`每个项目最多 ${MAX_CHAINS} 条分析链，请先删除不用的`);
    }

    const now = new Date().toISOString();
    const chain: Chain = {
      id: `chain-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      title: name,
      createdAt: now,
      updatedAt: now,
      items: [],
    };
    const written = this.write({ chains: [chain, ...data.chains] }, expectedRevision, `chains/${chain.id}`, JSON.stringify({ title: name }));
    return { chain, revision: written.revision };
  }

  rename(id: string, title: unknown, expectedRevision = -1): { chain: Chain; revision: number } {
    const name = readText(title, MAX_TITLE_CHARS);
    if (!name) throw new ChainInvalidError("分析链标题不能为空");

    const { data, revision } = this.read();
    const target = data.chains.find((c) => c.id === id);
    if (!target) throw new ChainNotFoundError();

    const updated: Chain = { ...target, title: name, updatedAt: new Date().toISOString() };
    const written = this.write(
      { chains: data.chains.map((c) => (c.id === id ? updated : c)) },
      expectedRevision === -1 ? revision : expectedRevision,
      `chains/${id}`,
      JSON.stringify({ title: target.title }),
    );
    return { chain: updated, revision: written.revision };
  }

  remove(id: string, expectedRevision = -1): { revision: number } {
    const { data, revision } = this.read();
    if (!data.chains.some((c) => c.id === id)) throw new ChainNotFoundError();
    const written = this.write(
      { chains: data.chains.filter((c) => c.id !== id) },
      expectedRevision === -1 ? revision : expectedRevision,
      `chains/${id}`,
      "delete",
    );
    return { revision: written.revision };
  }

  addItem(chainId: string, input: ChainItemInput, expectedRevision = -1): { chain: Chain; item: ChainItem; revision: number } {
    const { data, revision } = this.read();
    const target = data.chains.find((c) => c.id === chainId);
    if (!target) throw new ChainNotFoundError();
    if (target.items.length >= MAX_CHAIN_ITEMS) {
      throw new ChainLimitError(`每条分析链最多 ${MAX_CHAIN_ITEMS} 步，请先删掉不用的步骤`);
    }

    const item: ChainItem = {
      id: `step-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      at: new Date().toISOString(),
    };
    const question = readText(input.question, MAX_QUESTION_CHARS);
    const sql = readText(input.sql, MAX_SQL_CHARS);
    const note = readText(input.note, MAX_NOTE_CHARS);
    const card = snapshotCard(input.card);
    if (question) item.question = question;
    if (sql) item.sql = sql;
    if (note) item.note = note;
    if (card) item.card = card;

    // 既没有卡片也没有 SQL 的一步没有复现价值
    if (!item.card && !item.sql) {
      throw new ChainInvalidError("这一步既没有 SQL 也没有答案卡，无法入链");
    }

    const updated: Chain = { ...target, items: [...target.items, item], updatedAt: item.at };
    const written = this.write(
      { chains: data.chains.map((c) => (c.id === chainId ? updated : c)) },
      expectedRevision === -1 ? revision : expectedRevision,
      `chains/${chainId}`,
      `+item ${item.id}`,
    );
    return { chain: updated, item, revision: written.revision };
  }

  removeItem(chainId: string, itemId: string, expectedRevision = -1): { chain: Chain; revision: number } {
    const { data, revision } = this.read();
    const target = data.chains.find((c) => c.id === chainId);
    if (!target) throw new ChainNotFoundError();
    if (!target.items.some((i) => i.id === itemId)) throw new ChainNotFoundError("该步骤不存在");

    const updated: Chain = {
      ...target,
      items: target.items.filter((i) => i.id !== itemId),
      updatedAt: new Date().toISOString(),
    };
    const written = this.write(
      { chains: data.chains.map((c) => (c.id === chainId ? updated : c)) },
      expectedRevision === -1 ? revision : expectedRevision,
      `chains/${chainId}`,
      `-item ${itemId}`,
    );
    return { chain: updated, revision: written.revision };
  }
}

function isChainShaped(value: unknown): value is Chain {
  if (!value || typeof value !== "object") return false;
  const chain = value as Partial<Chain>;
  return typeof chain.id === "string"
    && typeof chain.title === "string"
    && Array.isArray(chain.items);
}

// ============================================================================
// 确定性 Markdown 草稿（不调 LLM）
// ============================================================================

const CALIBER_KIND_LABELS: Record<string, string> = {
  user: "用户指定",
  verified: "已验证",
  default: "默认",
  dictionary: "字典",
  model: "模型",
};

function oneLine(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * 由链数据拼一份 Markdown 草稿。
 *
 * 只做模板拼装：同样的链，任何时候导出都是同一段文字。
 * 卡片缺字段就整行省略，不用占位符凑数。
 */
export function renderChainMarkdown(chain: Chain): string {
  const lines: string[] = [];
  lines.push(`# ${chain.title}`);
  lines.push("");
  const created = chain.createdAt.slice(0, 10);
  lines.push(`> 分析链 · ${chain.items.length} 步 · 创建于 ${created}`);
  lines.push("");

  if (chain.items.length === 0) {
    lines.push("_（还没有步骤）_");
    lines.push("");
    return lines.join("\n");
  }

  chain.items.forEach((item, index) => {
    const heading = item.question ? oneLine(item.question, 80) : item.card?.headline?.label ?? `第 ${index + 1} 步`;
    lines.push(`## ${index + 1}. ${heading}`);
    lines.push("");

    const meta: string[] = [];
    if (item.at) meta.push(`时间：${item.at.slice(0, 19).replace("T", " ")}`);
    if (item.card) {
      const caliber = item.card.caliber;
      if (caliber?.name) {
        const kind = CALIBER_KIND_LABELS[caliber.kind] ?? caliber.kind;
        meta.push(`口径：${caliber.name}（${kind}）`);
      }
      if (item.card.window?.start || item.card.window?.end) {
        meta.push(`时间窗：${item.card.window.start ?? "?"}~${item.card.window.end ?? "?"}`);
      }
      meta.push(`样本：${item.card.rowCount} 行`);
    }
    for (const line of meta) lines.push(`- ${line}`);

    if (item.card?.headline) {
      const h = item.card.headline;
      lines.push(`- 结论：${h.label} = ${h.value ?? "—"}${h.unit ? ` ${h.unit}` : ""}`);
    }
    lines.push("");

    const sql = item.sql ?? item.card?.sql;
    if (sql) {
      lines.push("```sql");
      lines.push(sql.trim());
      lines.push("```");
      lines.push("");
    }

    if (item.card) {
      const warnings = [...(item.card.caveats ?? []), ...(item.card.assumptions ?? [])];
      const failed = (item.card.checks ?? []).filter((c) => c.status !== "pass");
      if (warnings.length > 0 || failed.length > 0) {
        lines.push("**需要留意**");
        lines.push("");
        for (const w of warnings) lines.push(`- ${oneLine(w)}`);
        for (const c of failed) lines.push(`- [${c.status}] ${oneLine(c.message)}`);
        lines.push("");
      }
    }

    if (item.note) {
      lines.push(`> ${oneLine(item.note, 400)}`);
      lines.push("");
    }
  });

  return lines.join("\n");
}
