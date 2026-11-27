/**
 * Pi Data Agent Dashboard — 类型定义
 */

/** Dashboard 配置 */
export interface DashboardConfig {
  /** 服务端口（默认 3456） */
  port?: number;
  /** 项目目录 */
  projectDir: string;
  /** 是否自动打开浏览器（默认 true） */
  openBrowser?: boolean;
  /** 绑定地址（固定 127.0.0.1） */
  host?: "127.0.0.1";
}

/** Dashboard 实例句柄 */
export interface DashboardHandle {
  /** 访问 URL */
  url: string;
  /** 实际端口 */
  port: number;
  /** 写令牌（启动时从 dashboard-token 文件加载或生成，见 lifecycle.ts） */
  writeToken: string;
  /** 停止服务 */
  stop: () => Promise<void>;
}

/** API 统一成功响应 */
export interface ApiSuccessResponse<T = unknown> {
  data: T;
  meta: {
    requestId: string;
  };
}

/** API 统一错误响应 */
export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
  meta: {
    requestId: string;
  };
}

/**
 * Revision 包装的存储项（用于字典和口径的乐观并发控制）。
 *
 * v0.21 起定义收敛到 `src/store/revisioned-store.ts`；这里只做再导出，
 * 避免两份结构定义漂移。
 */
export type { RevisionedData } from "../store/revisioned-store.js";

/** 分页请求参数 */
export interface PaginationParams {
  page?: number;
  size?: number;
}

/** 分页响应 */
export interface PaginatedResponse<T> {
  items: T[];
  total: number;
  page: number;
  size: number;
  totalPages: number;
}

/** 报告类型 */
export type ReportType = "session" | "analysis";

/** 分析报告模式 */
export type AnalysisReportMode = "executive" | "detailed";

/** 报告摘要 */
export interface ReportSummary {
  id: string;
  title: string;
  summary: string;
  createdAt: string;
  file: string;
  datasets: string[];
  charts: ChartSummary[];
  /** 报告类型 */
  type?: ReportType;
  /** 报告模式（仅 analysis 报告） */
  reportMode?: AnalysisReportMode;
  /** 来源 Session ID（仅 analysis 报告） */
  sourceSessionId?: string;
  /** 来源 Session Report ID（仅 analysis 报告） */
  sourceSessionReportId?: string;
  /** 证据覆盖率（仅 analysis 报告） */
  evidenceCoverage?: number;
  /** 证据包 JSON 路径（仅 analysis 报告） */
  evidencePath?: string;
  /** 关联的正式报告 ID 列表（仅 session 报告） */
  analysisReportIds?: string[];
}

/** 图表摘要 */
export interface ChartSummary {
  id: string;
  title: string;
  generatedAt: string;
  sourceReport: string;
  sourceReportId: string;
  dataset?: string;
  /** 缩略图 URL 或 data URI */
  thumbnailUrl?: string;
  /** v0.21：生成该图表的分析 provenance id（可追溯到 SQL/口径） */
  provenanceId?: string;
}

/** 数据集列表项 */
export interface DatasetItem {
  /** 展示名：本地裸名，远程 `alias.table`（v0.27 D-2：与 SQL 里真正能用的名字一致） */
  name: string;
  /** 远程表为 null（懒统计，v0.27 D-4），本地表为真实行数；统计失败时为 -1 */
  rowCount: number | null;
  columnCount: number;
  /** 是否来自 ATTACH 的远程库 */
  remote?: boolean;
  /** 远程表的 catalog（= 连接别名），本地表不填 */
  catalog?: string;
  /** 远程表在远程库内部的 schema（MySQL 库名 / SQLite 的 main） */
  schema?: string;
}

/** 列统计信息 */
export interface ColumnStatsInfo {
  name: string;
  type: string;
  nullCount: number;
  nullRatio: number;
  uniqueCount: number;
  /** full | approximate | sample */
  calculationMode: "full" | "approximate" | "sample";
  min?: number | string;
  max?: number | string;
  avg?: number;
  topValues?: Array<{ value: unknown; count: number }>;
}

/** SQL 历史条目 */
export interface SqlHistoryEntry {
  id: string;
  naturalLanguageQuery: string;
  sql: string;
  timestamp: string;
  useCount: number;
  success: boolean;
  resultSummary?: string;
  notes?: string;
  /** v0.10 A-5: 用户手动固定（不参与容量淘汰，注入 L0 导航层） */
  pinned?: boolean;
  /** active | outdated | failed */
  status: "active" | "outdated" | "failed";
}

/** 口径条目（基于 CaliberEntry 扩展） */
export interface MetricEntry {
  id: string;
  name: string;
  /** 计算规则 */
  definition: string;
  datasets: string[];
  status: "user-confirmed" | "superseded";
  source: "user";
  revision: number;
  updatedAt: string;
  archived: boolean;
  /** v0.10 A-6: 备注（选填） */
  notes?: string;
  /** 原始问题（用于溯源） */
  question?: string;
  /** 用户选择的前提假设 */
  appliedAssumption?: string;
  /** v0.10 A-6: 旧口径迁移标记——true 时为只读"历史口径"，不参与常规 CRUD 与 L0 指标注入 */
  legacyCaliber?: boolean;
  /** v0.16 DC-1: 条目类型——"default-caliber" 为项目级默认口径（缺省视为普通指标定义） */
  kind?: "default-caliber";
  /** v0.16 D-2: 粒度（口径一等字段；缺省视为 per-row 并提示补全） */
  granularity?: MetricGranularity;
  /** v0.16 DC-1: 分母说明（如"有效订单数"） */
  denominator?: string;
  /** v0.16 DC-1: 是否含退货/取消单 */
  includeReturns?: boolean;
  /** v0.16 D-1: 是否启用（缺省 true；false 为用户停用默认口径） */
  active?: boolean;
  /** v0.33 KC-1: 命中次数（best-effort 统计；旧数据无此字段 → 视为 0） */
  hitCount?: number;
  /** v0.33 KC-1: 最后命中时间（ISO 8601） */
  lastUsedAt?: string;
}

/** v0.16 D-2: 度量粒度 */
export type MetricGranularity = "per-row" | "per-order" | "per-customer" | "per-product";