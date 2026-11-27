/**
 * v0.20 — 探索服务
 *
 * 触发 → 收集 schema → 关系推断（无 LLM）→ LLM 提议看板 → 确定性校验 → 原子落盘。
 *
 * 约束：
 * - 单飞（同一项目同时只有一轮）+ 合并（生成中再次触发只记 pending）
 * - 可取消：每个检查点读 cancelRequested，取消后不写半成品
 * - 失败保留旧产物，状态转 error/stale，不静默清空
 */

import { createHash } from "node:crypto";
import { loadConfig, toSecurityConfig } from "../config.js";
import { SecurityChecker } from "../security.js";
import type { DuckDBEngine } from "../engine/duckdb.js";
import { ConnectionConfigStore } from "../dashboard/services/connection-config-store.js";
import { createLogger } from "../utils/logger.js";
import { collectSchema, schemaFingerprint, selectPromptTables } from "./schema.js";
import { buildEntities, buildMermaid, inferRelations, mergeRelations, probeRelations } from "./relations.js";
import { proposeCards } from "./propose.js";
import { runCardSql, validateCard } from "./validate.js";
import { DashboardStore, RelationsStore } from "./store.js";
import type {
  CardData,
  CardType,
  DashboardCard,
  DashboardPayload,
  DashboardView,
  ExplorationTable,
  ExploreStatus,
  ProposedCard,
  RelationsPayload,
  RelationsView,
} from "./types.js";

const logger = createLogger("exploration");

/** 单张卡片 SQL 的执行超时（spec 要求 10 秒）；超时中断，避免拖死共享连接 */
const CARD_SQL_TIMEOUT_MS = 10_000;

/** 看板卡片总数上限（spec 4.3-5） */
const MAX_DASHBOARD_CARDS = 8;

/** KPI 卡片数量上限（spec 4.3-5） */
const MAX_DASHBOARD_KPI = 4;

/** 状态检查时 schema 指纹的缓存时长（避免每 2 秒轮询都全量扫 schema） */
const STATUS_FINGERPRINT_TTL_MS = 15_000;

type CallLLMFn = (prompt: string, systemPrompt?: string) => Promise<string>;

export interface ExploreServiceOptions {
  projectDir: string;
  cwd: string;
  callLLM?: CallLLMFn;
  /** 是否连接成功后自动生成（PI_DATA_AGENT_AUTO_EXPLORE）；路由侧不传，避免覆盖运行时配置 */
  autoExplore?: boolean;
  /** 项目知识摘要（表卡片/口径），用于提示词增强（可选） */
  getContextText?: () => string;
}

export interface CardPatch {
  title?: string;
  type?: CardType;
  x?: string;
  y?: string;
  unit?: string;
}

/** 带 HTTP 语义的探索错误（路由直接映射） */
export class ExploreError extends Error {
  constructor(
    message: string,
    readonly status: number = 400,
    readonly code: string = "EXPLORE_ERROR",
  ) {
    super(message);
  }
}

/** 单张卡片的稳定 id（同一标题+SQL 重生成后不变） */
function cardId(title: string, sql: string): string {
  const hash = createHash("sha256").update(`${title}\u0000${sql}`).digest("hex").slice(0, 10);
  return `card-${hash}`;
}

/** 项目级服务注册表（同一进程共享 running 状态） */
const registry = new Map<string, ExploreService>();

export function getExploreService(options: ExploreServiceOptions): ExploreService {
  const existing = registry.get(options.projectDir);
  if (existing) {
    existing.update(options);
    return existing;
  }
  const created = new ExploreService(options);
  registry.set(options.projectDir, created);
  return created;
}

/** 会话结束：取消所有进行中的探索并清空注册表 */
export function cancelAllExplorations(): void {
  for (const service of registry.values()) service.cancel();
  registry.clear();
}

export class ExploreService {
  private projectDir: string;
  private cwd: string;
  private callLLM?: CallLLMFn;
  private autoExplore: boolean;
  private getContextText?: () => string;
  private security: SecurityChecker;

  private running = false;
  private pending = false;
  private cancelRequested = false;
  private lastError?: string;
  private idleResolvers: Array<() => void> = [];
  /** status 轮询的 schema 指纹缓存（按 engine 实例 + TTL 失效） */
  private statusFingerprint: { engine: DuckDBEngine; fingerprint: string; at: number } | null = null;

  constructor(options: ExploreServiceOptions) {
    this.projectDir = options.projectDir;
    this.cwd = options.cwd;
    this.callLLM = options.callLLM;
    this.autoExplore = options.autoExplore ?? true;
    this.getContextText = options.getContextText;
    this.security = new SecurityChecker(toSecurityConfig(loadConfig({ cwd: options.cwd })));
  }

  update(options: ExploreServiceOptions): void {
    this.callLLM = options.callLLM;
    if (options.autoExplore !== undefined) this.autoExplore = options.autoExplore;
    this.cwd = options.cwd;
    if (options.getContextText) this.getContextText = options.getContextText;
  }

  cancel(): void {
    this.cancelRequested = true;
  }

  /** 等当前生成结束（退出前给 DuckDB 一个安全的收尾窗口） */
  async waitForIdle(timeoutMs = 3000): Promise<void> {
    if (!this.running) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.idleResolvers.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  // ==========================================================================
  // 状态与读取
  // ==========================================================================

  async status(engine: DuckDBEngine | null): Promise<ExploreStatus> {
    const relations = new RelationsStore(this.projectDir).read();
    const dashboard = new DashboardStore(this.projectDir).read();

    let dashboardStatus = dashboard?.payload.status;
    if (engine && dashboard && dashboardStatus !== "error") {
      try {
        const fingerprint = await this.cachedStatusFingerprint(engine);
        if (fingerprint !== dashboard.payload.fingerprint) dashboardStatus = "stale";
      } catch {
        // schema 读取失败时刻保持原状态，不误报 stale
      }
    }

    return {
      running: this.running,
      pending: this.pending,
      error: this.lastError,
      relations: {
        exists: !!relations,
        revision: relations?.revision ?? 0,
        generatedAt: relations?.payload.generatedAt,
        tableCount: relations?.payload.tables.length,
      },
      dashboard: {
        exists: !!dashboard,
        revision: dashboard?.revision ?? 0,
        status: dashboardStatus,
        generatedAt: dashboard?.payload.generatedAt,
        cardCount: dashboard?.payload.cards.length,
      },
      autoExplore: this.autoExplore,
    };
  }

  /** 状态轮询用的 schema 指纹（TTL 缓存；生成/重算后主动失效） */
  private async cachedStatusFingerprint(engine: DuckDBEngine): Promise<string> {
    const now = Date.now();
    const cached = this.statusFingerprint;
    if (cached && cached.engine === engine && now - cached.at < STATUS_FINGERPRINT_TTL_MS) {
      return cached.fingerprint;
    }
    const lite = await collectSchema(engine, { samples: false });
    const fingerprint = schemaFingerprint(lite);
    this.statusFingerprint = { engine, fingerprint, at: now };
    return fingerprint;
  }

  getRelations(): RelationsView | null {
    const stored = new RelationsStore(this.projectDir).read();
    if (!stored) return null;
    return {
      ...stored.payload,
      revision: stored.revision,
      needsRegenerate: !stored.payload.schema,
    };
  }

  async getDashboard(engine: DuckDBEngine | null): Promise<DashboardView | null> {
    const stored = new DashboardStore(this.projectDir).read();
    if (!stored) return null;

    if (engine && stored.payload.status !== "error") {
      try {
        const lite = await collectSchema(engine, { samples: false });
        if (schemaFingerprint(lite) !== stored.payload.fingerprint) {
          return { ...stored.payload, status: "stale", revision: stored.revision };
        }
      } catch {
        // 忽略：保持文件里的状态
      }
    }
    return { ...stored.payload, revision: stored.revision };
  }

  async cardData(engine: DuckDBEngine, id: string): Promise<CardData> {
    const stored = new DashboardStore(this.projectDir).read();
    const card = stored?.payload.cards.find((item) => item.id === id);
    if (!card) throw new ExploreError("卡片不存在", 404, "CARD_NOT_FOUND");

    const { result, error } = await runCardSql(
      card,
      (sql) => engine.query(sql, CARD_SQL_TIMEOUT_MS),
      this.security,
    );
    if (!result) {
      throw new ExploreError(error ?? "SQL 执行失败", 500, "CARD_QUERY_FAILED");
    }

    return {
      cardId: id,
      columns: result.columns.map((column) => column.name),
      rows: result.rows,
      rowCount: result.rows.length,
      truncated: result.truncated,
      empty: result.rows.length === 0,
    };
  }

  /**
   * v0.33 EX-3：导出看板快照用。
   *
   * 与 cardData 的区别：
   * - 一次跑完全部卡片，顺序与看板一致
   * - 单卡超时更紧（默认 5s）——导出是批量动作，不能一张卡拖住整页
   * - 单卡失败不抛错，记在 error 上，其余卡片照常导出（快照宁可缺一卡也要出得来）
   * - 仍然走完整安全链：结构校验 + 只读/路径检查（runCardSql 内部）
   */
  async snapshotCards(
    engine: DuckDBEngine,
    options: { timeoutMs?: number } = {},
  ): Promise<Array<{ card: DashboardCard; data?: CardData; error?: string }>> {
    const stored = new DashboardStore(this.projectDir).read();
    const cards = stored?.payload.cards ?? [];
    const timeoutMs = Math.max(500, options.timeoutMs ?? 5_000);

    const results: Array<{ card: DashboardCard; data?: CardData; error?: string }> = [];
    for (const card of cards) {
      const { result, error } = await runCardSql(
        card,
        (sql) => engine.query(sql, timeoutMs),
        this.security,
      );
      if (!result) {
        results.push({ card, error: error ?? "SQL 执行失败" });
        continue;
      }
      results.push({
        card,
        data: {
          cardId: card.id,
          columns: result.columns.map((column) => column.name),
          rows: result.rows,
          rowCount: result.rows.length,
          truncated: result.truncated,
          empty: result.rows.length === 0,
        },
      });
    }
    return results;
  }

  // ==========================================================================
  // 生成
  // ==========================================================================

  /** 自动触发：已有看板且 schema 未变则短路 */
  async maybeGenerate(engine: DuckDBEngine | null, reason: string): Promise<void> {
    if (!this.autoExplore || !engine) return;
    // 单飞 + 合并：生成中再次触发只记 pending，当前轮结束后再跑一次（spec §7）
    if (this.running) {
      this.pending = true;
      return;
    }

    try {
      const stored = new DashboardStore(this.projectDir).read();
      const relations = new RelationsStore(this.projectDir).read();
      if (stored && relations && stored.payload.status === "ready") {
        const lite = await collectSchema(engine, { samples: false });
        if (schemaFingerprint(lite) === stored.payload.fingerprint) return;
      }
    } catch (err) {
      logger.debug(`自动探索跳过检查失败: ${err instanceof Error ? err.message : String(err)}`);
    }

    logger.debug(`自动探索启动（${reason}）`);
    void this.generate(engine);
  }

  /** 手动/自动生成入口：异步单飞，错误写入 status */
  async generate(engine: DuckDBEngine | null): Promise<void> {
    if (!engine) {
      this.lastError = "数据库不可用，无法探索";
      return;
    }
    if (this.running) {
      this.pending = true;
      return;
    }

    this.running = true;
    this.lastError = undefined;
    this.cancelRequested = false;
    this.statusFingerprint = null;

    try {
      do {
        this.pending = false;
        await this.runOnce(engine);
      } while (this.pending && !this.cancelRequested);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      logger.warn(`探索失败: ${this.lastError}`);
    } finally {
      this.running = false;
      // 无论正常结束、取消还是异常，都清掉 pending，避免状态接口永久显示「排队中」
      this.pending = false;
      const resolvers = this.idleResolvers;
      this.idleResolvers = [];
      for (const resolve of resolvers) resolve();
    }
  }

  private active(): boolean {
    return !this.cancelRequested;
  }

  private async runOnce(engine: DuckDBEngine): Promise<void> {
    const schema = await collectSchema(engine);
    if (!this.active()) return;
    if (schema.length === 0) {
      this.lastError = "当前项目没有可探索的表";
      return;
    }

    await this.generateRelations(schema);
    if (!this.active()) return;

    await this.generateDashboard(engine, schema);
  }

  private async generateRelations(schema: ExplorationTable[]): Promise<void> {
    const previous = new RelationsStore(this.projectDir).read();
    const inferred = [...probeRelations(), ...inferRelations(schema)];
    const merged = mergeRelations(inferred, previous?.payload ?? { relations: [], rejectedRelations: [] });

    const sourceKind = new ConnectionConfigStore(this.projectDir).read()?.kind ?? "local";
    const payload: RelationsPayload = {
      generatedAt: new Date().toISOString(),
      sourceKind,
      tables: schema.map((table) => table.displayName),
      entities: buildEntities(schema),
      relations: merged.relations,
      rejectedRelations: merged.rejectedRelations,
      mermaid: buildMermaid(schema, merged.relations),
      // 只存结构，不存样例（样例可能含业务数据）
      schema: schema.map(({ sample: _sample, ...structure }) => structure),
    };

    new RelationsStore(this.projectDir).write(payload, -1);
  }

  private async generateDashboard(engine: DuckDBEngine, schema: ExplorationTable[]): Promise<void> {
    const fingerprint = schemaFingerprint(schema);
    const previous = new DashboardStore(this.projectDir).read();
    const base = {
      generatedAt: new Date().toISOString(),
      fingerprint,
      cards: previous?.payload.cards ?? [],
      rejected: previous?.payload.rejected ?? [],
    };

    if (!this.callLLM) {
      this.persistDashboard({ ...base, status: "error", error: "未配置模型，无法自动生成看板" });
      return;
    }

    const proposal = await proposeCards(
      selectPromptTables(schema),
      this.callLLM,
      this.getContextText?.(),
    );
    if (!this.active()) return;

    if ("error" in proposal) {
      this.persistDashboard({ ...base, status: "error", error: proposal.error });
      return;
    }

    const cards: DashboardCard[] = [];
    const rejected: Array<{ title: string; reason: string }> = [];
    let kpiCount = 0;

    for (const candidate of proposal.cards) {
      if (!this.active()) return;
      const result = await validateCard(candidate, {
        security: this.security,
        tables: schema,
        runSql: (sql) => engine.query(sql, CARD_SQL_TIMEOUT_MS),
      });

      if (result.ok && result.card) {
        // spec 4.3-5：卡片总数 ≤ 8，KPI ≤ 4
        if (cards.length >= MAX_DASHBOARD_CARDS) {
          rejected.push({ title: candidate.title, reason: `超过卡片总数上限（${MAX_DASHBOARD_CARDS}）` });
          continue;
        }
        if (result.card.type === "kpi" && kpiCount >= MAX_DASHBOARD_KPI) {
          rejected.push({ title: candidate.title, reason: `超过 KPI 卡片上限（${MAX_DASHBOARD_KPI}）` });
          continue;
        }
        if (result.card.type === "kpi") kpiCount += 1;
        cards.push({
          id: cardId(result.card.title, result.card.sql),
          title: result.card.title,
          rationale: result.card.rationale,
          type: result.card.type,
          sql: result.card.sql,
          x: result.card.x,
          y: result.card.y,
          unit: result.card.unit,
          limit: result.card.limit,
          updatedAt: new Date().toISOString(),
        });
      } else {
        rejected.push({ title: candidate.title, reason: result.reason ?? "未通过校验" });
      }
    }

    this.persistDashboard({
      ...base,
      status: "ready",
      cards,
      rejected,
      error: cards.length === 0 ? "所有提议均未通过校验" : undefined,
    });
  }

  private persistDashboard(payload: DashboardPayload): void {
    new DashboardStore(this.projectDir).write(payload, -1);
  }

  // ==========================================================================
  // 关系反馈
  // ==========================================================================

  /** 只重算关系（不调 LLM，同步返回最新视图） */
  async regenerateRelations(engine: DuckDBEngine | null): Promise<RelationsView> {
    if (!engine) throw new ExploreError("数据库不可用，无法生成关系图", 503, "ENGINE_UNAVAILABLE");
    this.statusFingerprint = null;
    const schema = await collectSchema(engine);
    if (schema.length === 0) throw new ExploreError("当前项目没有可探索的表", 400, "NO_TABLES");

    await this.generateRelations(schema);
    const view = this.getRelations();
    if (!view) throw new ExploreError("关系图生成失败", 500, "RELATIONS_FAILED");
    return view;
  }

  feedbackRelation(id: string, action: "confirm" | "reject", expectedRevision: number): RelationsView {
    const stored = new RelationsStore(this.projectDir).read();
    if (!stored) throw new ExploreError("尚未生成关系图", 404, "RELATIONS_NOT_FOUND");

    const relation = stored.payload.relations.find((item) => item.id === id);
    if (!relation) throw new ExploreError("关系不存在", 404, "RELATION_NOT_FOUND");

    if (action === "confirm") {
      relation.source = "confirmed";
      relation.confidence = 1;
    }

    const relations = action === "reject"
      ? stored.payload.relations.filter((item) => item.id !== id)
      : stored.payload.relations;

    const rejectedRelations = action === "reject"
      ? [...stored.payload.rejectedRelations, { from: relation.from, to: relation.to, rejectedAt: new Date().toISOString() }]
      : stored.payload.rejectedRelations;

    // 关系变化后同步重建 Mermaid：否则「复制 Mermaid」/前端渲染拿到的仍是旧图
    const mermaid = stored.payload.schema
      ? buildMermaid(stored.payload.schema, relations)
      : stored.payload.mermaid;

    const written = new RelationsStore(this.projectDir).write({
      ...stored.payload,
      relations,
      rejectedRelations,
      mermaid,
    }, expectedRevision);

    return {
      ...written.payload,
      revision: written.revision,
      needsRegenerate: !written.payload.schema,
    };
  }

  // ==========================================================================
  // 卡片编辑
  // ==========================================================================

  async updateCard(
    engine: DuckDBEngine,
    id: string,
    patch: CardPatch,
    expectedRevision: number,
  ): Promise<DashboardView> {
    const stored = new DashboardStore(this.projectDir).read();
    if (!stored) throw new ExploreError("尚未生成看板", 404, "DASHBOARD_NOT_FOUND");
    const card = stored.payload.cards.find((item) => item.id === id);
    if (!card) throw new ExploreError("卡片不存在", 404, "CARD_NOT_FOUND");

    const merged: DashboardCard = {
      ...card,
      ...("title" in patch && patch.title ? { title: patch.title } : {}),
      ...("type" in patch && patch.type ? { type: patch.type } : {}),
      ...("x" in patch ? { x: patch.x } : {}),
      ...("y" in patch ? { y: patch.y } : {}),
      ...("unit" in patch ? { unit: patch.unit } : {}),
      updatedAt: new Date().toISOString(),
    };

    const schema = await collectSchema(engine, { samples: false });
    const result = await validateCard(
      { ...merged, limit: merged.limit },
      { security: this.security, tables: schema, runSql: (sql) => engine.query(sql, CARD_SQL_TIMEOUT_MS) },
    );
    if (!result.ok || !result.card) {
      throw new ExploreError(result.reason ?? "卡片未通过校验", 400, "CARD_INVALID");
    }

    const updated: DashboardCard = {
      ...merged,
      title: result.card.title,
      type: result.card.type,
      x: result.card.x,
      y: result.card.y,
      unit: result.card.unit,
      limit: result.card.limit,
    };

    const cards = stored.payload.cards.map((item) => (item.id === id ? updated : item));
    const written = new DashboardStore(this.projectDir).write({ ...stored.payload, cards }, expectedRevision);
    return { ...written.payload, revision: written.revision };
  }

  /**
   * v0.23 W-2：从查询 Tab 固定一张卡片到看板。
   *
   * 与 AI 提议走同一个 validateCard（可执行 + 只读 + 列引用校验），
   * 落盘沿用看板 JSON 的 revision 乐观锁。
   */
  async addCard(
    engine: DuckDBEngine,
    input: {
      title: string;
      type: CardType;
      sql: string;
      x?: string;
      y?: string;
      unit?: string;
      rationale?: string;
    },
  ): Promise<DashboardView> {
    const stored = new DashboardStore(this.projectDir).read();
    if (!stored) throw new ExploreError("尚未生成看板", 404, "DASHBOARD_NOT_FOUND");
    if (stored.payload.cards.length >= MAX_DASHBOARD_CARDS) {
      throw new ExploreError(`看板卡片已达上限 ${MAX_DASHBOARD_CARDS} 张，请先删除不需要的卡片`, 409, "CARD_LIMIT_REACHED");
    }

    const candidate: ProposedCard = {
      title: String(input.title ?? "").trim(),
      rationale: input.rationale?.trim() || "从查询 Tab 固定",
      type: input.type,
      sql: input.sql,
      x: input.x,
      y: input.y,
      unit: input.unit,
    };
    const schema = await collectSchema(engine, { samples: false });
    const result = await validateCard(candidate, {
      security: this.security,
      tables: schema,
      runSql: (sql) => engine.query(sql, CARD_SQL_TIMEOUT_MS),
    });
    if (!result.ok || !result.card) {
      throw new ExploreError(result.reason ?? "卡片未通过校验", 400, "CARD_INVALID");
    }

    const card: DashboardCard = {
      id: `card_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      title: result.card.title,
      rationale: result.card.rationale,
      type: result.card.type,
      sql: result.card.sql,
      x: result.card.x,
      y: result.card.y,
      unit: result.card.unit,
      limit: result.card.limit,
      updatedAt: new Date().toISOString(),
    };

    const written = new DashboardStore(this.projectDir).write(
      { ...stored.payload, cards: [...stored.payload.cards, card] },
      stored.revision,
    );
    return { ...written.payload, revision: written.revision };
  }

  deleteCard(id: string, expectedRevision: number): DashboardView {
    const stored = new DashboardStore(this.projectDir).read();
    if (!stored) throw new ExploreError("尚未生成看板", 404, "DASHBOARD_NOT_FOUND");
    if (!stored.payload.cards.some((item) => item.id === id)) {
      throw new ExploreError("卡片不存在", 404, "CARD_NOT_FOUND");
    }

    const cards = stored.payload.cards.filter((item) => item.id !== id);
    const written = new DashboardStore(this.projectDir).write({ ...stored.payload, cards }, expectedRevision);
    return { ...written.payload, revision: written.revision };
  }
}
