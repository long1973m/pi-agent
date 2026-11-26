/**
 * S2.1 load-data — 加载数据文件到 DuckDB
 *
 * 支持格式：CSV, TSV, Parquet, JSON, Excel（.xlsx/.xls）
 * - CSV/TSV/Parquet/JSON：DuckDB read_csv_auto / read_json_auto 自动检测
 * - Excel：Node 侧 SheetJS 解析 → 临时 CSV → 复用 read_csv_auto（类型推断与 CSV 一致）
 *
 * 流程：安全层路径检查 → DuckDB CREATE TABLE AS SELECT → 返回表概览
 *
 * v0.9：
 * - 抽出共享加载函数 loadFileIntoTable，供 load_data 工具与 Dashboard 上传自动加载共用
 * - 加载成功后 best-effort 生成"数据体检卡"（hooks/data-profile.ts，失败静默跳过）
 */

import type { ToolDefinition, AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import { basename, extname, join } from "node:path";
import {
  statSync, existsSync, writeFileSync, unlinkSync, openSync, readSync, closeSync, readFileSync, globSync,
  mkdirSync, mkdtempSync, rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { gunzipSync, inflateRawSync } from "node:zlib";
import * as XLSX from "xlsx";
import type { ToolContext, ToolRegisterParams } from "./tool-context.js";
import type { TableOverview } from "../types.js";
import { formatQueryResult } from "./tool-context.js";
import { resolveConfirmGate } from "../security.js";
import { executeWithRecovery, recoveryResultToToolResult } from "../error-recovery.js";
import type { DuckDBEngine } from "../engine/duckdb.js";
import type { DataDictionaryManager } from "../hooks/data-dictionary.js";
import { profileTable, formatProfileCard, type TableProfile } from "../hooks/data-profile.js";
import { createLogger } from "../utils/logger.js";
import { formatFileSize } from "../utils/format.js";

const logger = createLogger("load-data");

/** 文件大小阈值（500MB），超过时提示用户确认 */
const LARGE_FILE_THRESHOLD = 500 * 1024 * 1024;

/** Excel 解析防护：单文件总 cell 数上限（防 zip bomb） */
const MAX_EXCEL_CELLS = 5_000_000;

/** Excel 解析防护：转换后 CSV 文本体积上限 */
const MAX_EXCEL_CSV_BYTES = 200 * 1024 * 1024;

// ============================================================================
// v0.23 W-8：zip / gz 解包与 JSON flatten 防护上限
// ============================================================================

/** zip 压缩包本身的大小上限（整包读入内存前先拦） */
const MAX_ARCHIVE_COMPRESSED_BYTES = 512 * 1024 * 1024;
/** 单个解包成员解压后的大小上限（防 zip bomb） */
const MAX_ARCHIVE_MEMBER_BYTES = 512 * 1024 * 1024;
/** 一次解包的全部成员解压后总量上限 */
const MAX_ARCHIVE_TOTAL_BYTES = 1024 * 1024 * 1024;
/** 单次解包的成员数量上限 */
const MAX_ARCHIVE_ENTRIES = 200;

/** 压缩包内允许加载的成员扩展名 */
const ARCHIVE_MEMBER_EXTENSIONS = new Set([
  ".csv", ".tsv", ".json", ".jsonl", ".ndjson", ".parquet", ".xlsx", ".xls",
]);

/** JSON flatten 的源文件大小上限 */
const MAX_JSON_FLATTEN_BYTES = 200 * 1024 * 1024;
/** JSON flatten 展开后的行数上限（防止数组展开爆内存） */
const MAX_JSON_FLATTEN_ROWS = 1_000_000;
/** flatten 结果里回显的预览行数 */
const JSON_FLATTEN_PREVIEW_ROWS = 5;

/** read_csv_auto 逃生参数（F2，仅 csv/tsv 生效）：类型推断或日期解析不符合预期时使用 */export interface ReadCsvOptions {
  /** 首行是否为表头 */
  header?: boolean;
  /** 日期解析格式，如 "%m/%d/%Y"（混合日期格式整表拒绝时的逃生口） */
  dateformat?: string;
  /** 时间戳解析格式 */
  timestampformat?: string;
  /** 类型推断采样行数（默认 20480；大文件混型列失败时调大） */
  sample_size?: number;
  /** 解析错误行跳过而非整表拒绝 */
  ignore_errors?: boolean;
  /** 所有列先按 VARCHAR 读入（完全放弃自动类型推断） */
  all_varchar?: boolean;
  /** 行尾列数不足时补齐 NULL */
  null_padding?: boolean;
  /** 字段分隔符（覆盖自动嗅探） */
  delimiter?: string;
  /** 指定列类型，如 { amount: "VARCHAR" } —— 避免数值列被误判 */
  types?: Record<string, string>;
}

/** load-data 参数 */
const LoadDataParams = Type.Object({
  file_path: Type.Union([
    Type.String({ description: "数据文件路径（CSV/TSV/Parquet/JSON/Excel），支持 glob（如 data/*.csv）" }),
    Type.Array(Type.String(), { description: "多个文件路径（按同一结构加载到一张表）" }),
  ], { description: "数据文件路径；支持单文件、glob、或路径数组" }),
  format: Type.Optional(Type.String({
    description: "文件格式（csv/tsv/parquet/json/xlsx），省略时自动检测",
  })),
  mode: Type.Optional(Type.Union([Type.Literal("replace"), Type.Literal("append")], {
    description: "多文件/重复加载模式：replace 重建表（默认）| append 追加到已有表（列结构必须一致）",
  })),
  table_name: Type.Optional(Type.String({
    description: "目标表名，省略时用文件名（去扩展名）",
  })),
  sheet_name: Type.Optional(Type.Union([
    Type.String({ description: "Excel 工作表名；传 \"all\" 加载全部 sheet" }),
    Type.Array(Type.String(), { description: "要加载的 sheet 名列表（每个 sheet 建一张 <table>__<sheet>）" }),
  ], {
    description: "Excel 工作表名（仅 .xlsx/.xls）；省略取第一个 sheet；支持数组或 \"all\" 加载多个 sheet",
  })),
  encoding: Type.Optional(Type.String({
    description: "CSV/TSV 文本编码（utf-8 / gb18030 / gbk / latin1 / utf-16le / utf-16be）；省略时自动探测",
  })),
  flatten: Type.Optional(Type.Boolean({
    description: "JSON 展开：嵌套对象压成 a.b 列，单层标量数组逐元素展开成多行；更深嵌套会被拒绝",
  })),
  read_options: Type.Optional(Type.Object({
    header: Type.Optional(Type.Boolean({ description: "首行是否为表头（默认自动检测）" })),
    dateformat: Type.Optional(Type.String({ description: "日期解析格式，如 %m/%d/%Y；混合日期被整体拒绝时用它" })),
    timestampformat: Type.Optional(Type.String({ description: "时间戳解析格式" })),
    sample_size: Type.Optional(Type.Integer({ description: "类型推断采样行数，默认 20480" })),
    ignore_errors: Type.Optional(Type.Boolean({ description: "跳过无法解析的行，而非整表拒绝" })),
    all_varchar: Type.Optional(Type.Boolean({ description: "全部列按 VARCHAR 读入，不做自动类型推断" })),
    null_padding: Type.Optional(Type.Boolean({ description: "行尾列数不足时补齐 NULL" })),
    delimiter: Type.Optional(Type.String({ description: "字段分隔符，覆盖自动嗅探" })),
    types: Type.Optional(Type.Record(Type.String(), Type.String(), {
      description: "指定列类型，如 { amount: \"VARCHAR\" }",
    })),
  }, {
    description: "read_csv_auto 逃生参数（仅 csv/tsv/Excel 临时 CSV 生效）：类型推断或日期解析失败时使用",
  })),
});

/** 从文件路径推导表名（load_data 与上传自动加载共用同一规则） */
export function deriveTableName(filePath: string): string {
  return basename(filePath).replace(/\.[^.]+$/, "").replace(/[^a-zA-Z0-9_]/g, "_");
}

/** v0.23 W-7：把单文件/数组/glob 展开为去重后的文件列表 */
function expandFilePaths(input: string | string[]): string[] {
  const raw = Array.isArray(input) ? input : [input];
  const result: string[] = [];
  for (const item of raw) {
    const value = String(item ?? "").trim();
    if (!value) continue;
    if (/[*?[\]{}]/.test(value)) {
      const matches = globSync(value).map(String).sort();
      result.push(...matches);
    } else {
      result.push(value);
    }
  }
  return [...new Set(result)];
}

/** 多 sheet 表名：<base>__<sanitized sheet>，并处理 sanitize 后的重名 */
function sheetTableName(base: string, sheet: string, used: Set<string>): string {
  // 保留 Unicode 字母/数字（中文 sheet 名不应被压成下划线）
  const safe = sheet.trim().replace(/[^\p{L}\p{N}_]/gu, "_") || "sheet";
  let candidate = `${base}__${safe}`;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}__${safe}_${suffix++}`;
  }
  used.add(candidate);
  return candidate;
}

function detectFormat(filePath: string, format?: string): string {
  const aliases: Record<string, string> = {
    csv: "csv", tsv: "tsv", parquet: "parquet", pq: "parquet",
    json: "json", jsonl: "json", ndjson: "json",
    xlsx: "excel", xls: "excel", excel: "excel",
  };
  if (format) {
    const key = format.toLowerCase().replace(/^\./, "");
    return aliases[key] ?? key;
  }
  const ext = extname(filePath).toLowerCase().replace(".", "");
  return aliases[ext] ?? "csv";
}

/** magic bytes 兜底：内容以 PK\x03\x04 开头（zip 容器，xlsx 的底层格式） */
function looksLikeExcelBuffer(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && buffer[2] === 0x03 && buffer[3] === 0x04;
}

/** 读取文件头部若干字节（用于 magic bytes 检测） */
function readMagicBytes(filePath: string, bytes = 4): Buffer | null {
  try {
    const fd = openSync(filePath, "r");
    try {
      const buffer = Buffer.alloc(bytes);
      const read = readSync(fd, buffer, 0, bytes, 0);
      return buffer.subarray(0, read);
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

/** 编码探测上限：非 UTF-8 需要整文件转码，超过 200MB 直接拒绝 */
const MAX_TRANSCODE_BYTES = 200 * 1024 * 1024;

function hasPrefix(buffer: Buffer, prefix: number[]): boolean {
  return prefix.every((byte, index) => buffer[index] === byte);
}

function normalizeEncodingLabel(raw: string): string {
  const value = raw.trim().toLowerCase().replace(/_/g, "-");
  if (value === "utf8" || value === "utf-8") return "utf-8";
  if (value === "utf16le" || value === "utf-16le") return "utf-16le";
  if (value === "utf16be" || value === "utf-16be") return "utf-16be";
  if (value === "gbk" || value === "gb2312" || value === "gb18030") return "gb18030";
  if (value === "latin1" || value === "windows-1252") return "windows-1252";
  throw new LoadSourceError(`不支持的 encoding: ${raw}（可用 utf-8 / gb18030 / gbk / latin1 / utf-16le / utf-16be）`);
}

/**
 * 探测文本编码（BOM 优先；UTF-8 严格校验失败回退 GB18030）。
 *
 * 只解码前 64KB 做判断；为避免多字节字符跨界误判，失败时逐步回退尾部字节。
 */
function detectTextEncoding(buffer: Buffer): string {
  if (hasPrefix(buffer, [0xef, 0xbb, 0xbf])) return "utf-8";
  if (hasPrefix(buffer, [0xff, 0xfe])) return "utf-16le";
  if (hasPrefix(buffer, [0xfe, 0xff])) return "utf-16be";

  const sample = buffer.subarray(0, Math.min(buffer.length, 64 * 1024));
  for (let trim = 0; trim <= 3 && sample.length - trim > 0; trim++) {
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(sample.subarray(0, sample.length - trim));
      return "utf-8";
    } catch {
      // 继续回退尾部再试
    }
  }
  return "gb18030";
}

/**
 * 非 UTF-8 / 带 BOM 的文本文件转码为临时 UTF-8 CSV。
 * 返回 null 表示原文件可直接交给 DuckDB。
 */
function prepareTextEncoding(
  filePath: string,
  explicitEncoding?: string,
): { path: string; cleanup: () => void; encodingUsed: string } | null {
  const buffer = readFileSync(filePath);
  if (buffer.length > MAX_TRANSCODE_BYTES) {
    if (explicitEncoding) {
      throw new LoadSourceError(`文件超过 ${formatFileSize(MAX_TRANSCODE_BYTES)}，无法转码，请先自行转为 UTF-8`);
    }
    return null;
  }

  const label = explicitEncoding ? normalizeEncodingLabel(explicitEncoding) : detectTextEncoding(buffer);
  const hasBom =
    hasPrefix(buffer, [0xef, 0xbb, 0xbf]) ||
    hasPrefix(buffer, [0xff, 0xfe]) ||
    hasPrefix(buffer, [0xfe, 0xff]);

  if (label === "utf-8" && !hasBom && !explicitEncoding) {
    return null;
  }

  let text: string;
  try {
    text = new TextDecoder(label, { fatal: true }).decode(buffer);
  } catch (err) {
    throw new LoadSourceError(
      `按 ${label} 解码失败：${err instanceof Error ? err.message : String(err)}。` +
        "请用 encoding 参数显式指定正确编码。",
    );
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const outPath = join(tmpdir(), `pi-data-agent_utf8_${Date.now()}_${randomUUID().slice(0, 8)}.csv`);
  writeFileSync(outPath, text, "utf-8");
  return {
    path: outPath,
    encodingUsed: label,
    cleanup: () => {
      try {
        unlinkSync(outPath);
      } catch {
        // 清理失败不影响主流程
      }
    },
  };
}

/** 列出 Excel 内全部 sheet 名（只读 sheet 元数据，避免加载数据本身） */
export function listExcelSheets(filePath: string): string[] {
  if (!existsSync(filePath)) throw new LoadSourceError(`文件不存在: ${filePath}`);
  const magic = readMagicBytes(filePath, 8);
  const isZip = !!magic && magic[0] === 0x50 && magic[1] === 0x4b;
  const isOle2 = !!magic && magic[0] === 0xd0 && magic[1] === 0xcf && magic[2] === 0x11 && magic[3] === 0xe0;
  if (!isZip && !isOle2) {
    throw new LoadSourceError("文件不是有效的 Excel 文件（文件头校验失败）");
  }
  try {
    const workbook = XLSX.read(readFileSync(filePath), { type: "buffer", bookSheets: true });
    return workbook.SheetNames;
  } catch (err) {
    throw new LoadSourceError(
      `读取 Excel sheet 列表失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** 将 ReadCsvOptions 序列化为 read_csv_auto 的命名参数片段（含转义与类型校验） */
function formatReadCsvArgs(opts?: ReadCsvOptions): string {
  if (!opts) return "";
  const parts: string[] = [];
  const str = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const add = (name: string, value: string) => parts.push(`${name}=${value}`);
  if (opts.header !== undefined) add("header", String(opts.header));
  if (opts.dateformat !== undefined) add("dateformat", str(opts.dateformat));
  if (opts.timestampformat !== undefined) add("timestampformat", str(opts.timestampformat));
  if (opts.sample_size !== undefined && Number.isFinite(opts.sample_size)) {
    add("sample_size", String(Math.max(1, Math.floor(opts.sample_size))));
  }
  if (opts.ignore_errors !== undefined) add("ignore_errors", String(opts.ignore_errors));
  if (opts.all_varchar !== undefined) add("all_varchar", String(opts.all_varchar));
  if (opts.null_padding !== undefined) add("null_padding", String(opts.null_padding));
  if (opts.delimiter !== undefined) add("delim", str(opts.delimiter));
  if (opts.types && Object.keys(opts.types).length > 0) {
    const entries = Object.entries(opts.types).map(([k, v]) => `${str(k)}: ${str(v)}`).join(", ");
    add("types", `{${entries}}`);
  }
  return parts.length ? `, ${parts.join(", ")}` : "";
}

function buildDuckDBReadSql(filePath: string, format: string, readOptions?: ReadCsvOptions): string {
  // 转义 SQL 字符串中的单引号
  const safePath = filePath.replace(/'/g, "''");
  switch (format) {
    case "csv":
      return `read_csv_auto('${safePath}'${formatReadCsvArgs(readOptions)})`;
    case "tsv": {
      // 用户显式指定 delimiter 时以其为准，避免与默认 delim='\t' 冲突
      const delimPart = readOptions?.delimiter !== undefined ? "" : `, delim='\t'`;
      return `read_csv_auto('${safePath}'${delimPart}${formatReadCsvArgs(readOptions)})`;
    }
    case "parquet":
      return `read_parquet('${safePath}')`;
    case "json":
      return `read_json_auto('${safePath}')`;
    default:
      return `read_csv_auto('${safePath}'${formatReadCsvArgs(readOptions)})`;
  }
}

// ============================================================================
// Excel → 临时 CSV 转换（A-1）
// ============================================================================

/** Excel 源准备结果 */
interface ExcelSource {
  kind: "excel";
  /** 转换出的临时 CSV 路径（加载完成后必须 cleanup） */
  csvPath: string;
  availableSheets: string[];
  selectedSheet: string;
  cleanup: () => void;
}

/** 非 Excel 源 */
interface DirectSource {
  kind: "direct";
  readSql: string;
  cleanup?: () => void;
  /** v0.23：实际使用的文本编码（仅 csv/tsv） */
  encodingUsed?: string;
  /** v0.23 W-8：JSON flatten 摘要（仅 flatten=true） */
  flatten?: JsonFlattenSummary;
}

/** 源准备失败（人话 reason） */
export class LoadSourceError extends Error {
  /** Excel 场景下的可用 sheet 列表（便于用户换 sheet 重试） */
  availableSheets?: string[];
}

// ============================================================================
// v0.23 W-8：zip / gz 解包
// ============================================================================

/** 解包出来的单个成员 */
export interface ArchiveMember {
  /** 临时文件绝对路径（文件名保留原始 basename，表名推导依赖它） */
  path: string;
  /** 压缩包内原始路径 */
  innerName: string;
}

export interface ArchiveExtraction {
  members: ArchiveMember[];
  /** 跳过的成员（目录、隐藏文件、不支持的格式） */
  skipped: string[];
  /** 删除整个临时目录 */
  cleanup: () => void;
}

interface ZipEntry {
  name: string;
  flags: number;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

/** 是否为支持的压缩包（只看扩展名，避免把 .xlsx 当成 zip 容器） */
function isArchivePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return lower.endsWith(".zip") || lower.endsWith(".gz");
}

function makeArchiveDir(): string {
  return mkdtempSync(join(tmpdir(), "pi-data-agent_unpack_"));
}

function removeArchiveDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // 清理失败不影响加载结果
  }
}

function decodeZipEntryName(raw: Buffer, flags: number): string {
  if (flags & 0x800) return raw.toString("utf8");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    // macOS/Windows 打包工具常用本地编码写文件名，中文场景按 GB18030 兜底
    return new TextDecoder("gb18030").decode(raw);
  }
}

function isSupportedMemberName(name: string): boolean {
  return ARCHIVE_MEMBER_EXTENSIONS.has(extname(name).toLowerCase());
}

/**
 * 校验 zip 成员路径并返回可安全落盘的 basename。
 *
 * 拒绝绝对路径、盘符、`..` 穿越；目录条目返回 null。
 */
function safeMemberBaseName(name: string): string | null {
  const normalized = name.replace(/\\/g, "/");
  if (!normalized || normalized.endsWith("/")) return null;
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    throw new LoadSourceError(`压缩包内含绝对路径条目，已拒绝: ${name}`);
  }
  const segments = normalized.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.some((segment) => segment === "..")) {
    throw new LoadSourceError(`压缩包含路径穿越条目（../），已拒绝: ${name}`);
  }
  const base = segments[segments.length - 1];
  if (!base || base.includes("\0")) {
    throw new LoadSourceError(`压缩包内条目名非法，已拒绝: ${name}`);
  }
  return base;
}

function readZipEntries(buffer: Buffer): ZipEntry[] {
  const EOCD_SIGNATURE = 0x06054b50;
  const CENTRAL_SIGNATURE = 0x02014b50;
  const minOffset = Math.max(0, buffer.length - 65_557);
  let eocd = -1;
  for (let index = buffer.length - 22; index >= minOffset; index--) {
    if (buffer.readUInt32LE(index) === EOCD_SIGNATURE) {
      eocd = index;
      break;
    }
  }
  if (eocd < 0) {
    throw new LoadSourceError("不是有效的 zip 文件（找不到中央目录，可能文件已损坏或被截断）");
  }

  const entryCount = buffer.readUInt16LE(eocd + 10);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || centralOffset === 0xffffffff) {
    throw new LoadSourceError("暂不支持 zip64 压缩包，请先解压后加载其中的文件");
  }

  const entries: ZipEntry[] = [];
  let offset = centralOffset;
  for (let index = 0; index < entryCount; index++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
      throw new LoadSourceError("zip 中央目录损坏，无法解包");
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    if (uncompressedSize === 0xffffffff || compressedSize === 0xffffffff) {
      throw new LoadSourceError("暂不支持 zip64 条目，请先解压后加载其中的文件");
    }
    const name = decodeZipEntryName(
      buffer.subarray(offset + 46, offset + 46 + nameLength),
      flags,
    );
    entries.push({ name, flags, method, compressedSize, uncompressedSize, localOffset });
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function extractZip(filePath: string, dir: string): ArchiveExtraction {
  if (statSync(filePath).size > MAX_ARCHIVE_COMPRESSED_BYTES) {
    throw new LoadSourceError(
      `zip 文件超过 ${formatFileSize(MAX_ARCHIVE_COMPRESSED_BYTES)}，请先解压后加载其中的文件`,
    );
  }

  const buffer = readFileSync(filePath);
  const entries = readZipEntries(buffer);
  if (entries.length > MAX_ARCHIVE_ENTRIES) {
    throw new LoadSourceError(`zip 内含 ${entries.length} 个条目，超过上限 ${MAX_ARCHIVE_ENTRIES}，请先解压后按需加载`);
  }

  const members: ArchiveMember[] = [];
  const skipped: string[] = [];
  let totalBytes = 0;

  for (const entry of entries) {
    const base = safeMemberBaseName(entry.name);
    if (base === null) continue; // 目录
    if (entry.name.split("/").some((part) => part === "__MACOSX") || base.startsWith(".")) {
      skipped.push(entry.name);
      continue;
    }
    if (!isSupportedMemberName(base)) {
      skipped.push(entry.name);
      continue;
    }
    if (entry.flags & 0x1) {
      throw new LoadSourceError(`zip 条目已加密，无法解包: ${entry.name}`);
    }
    if (entry.uncompressedSize > MAX_ARCHIVE_MEMBER_BYTES) {
      throw new LoadSourceError(
        `zip 条目 ${entry.name} 解压后约 ${formatFileSize(entry.uncompressedSize)}，超过单文件上限 ${formatFileSize(MAX_ARCHIVE_MEMBER_BYTES)}`,
      );
    }
    totalBytes += entry.uncompressedSize;
    if (totalBytes > MAX_ARCHIVE_TOTAL_BYTES) {
      throw new LoadSourceError(
        `zip 解压后总量超过 ${formatFileSize(MAX_ARCHIVE_TOTAL_BYTES)}，请先解压后按需加载`,
      );
    }

    if (entry.localOffset + 30 > buffer.length || buffer.readUInt32LE(entry.localOffset) !== 0x04034b50) {
      throw new LoadSourceError(`zip 条目头损坏: ${entry.name}`);
    }
    const localNameLength = buffer.readUInt16LE(entry.localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(entry.localOffset + 28);
    const dataStart = entry.localOffset + 30 + localNameLength + localExtraLength;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > buffer.length) {
      throw new LoadSourceError(`zip 条目数据被截断: ${entry.name}`);
    }

    let data: Buffer;
    if (entry.method === 0) {
      data = buffer.subarray(dataStart, dataEnd);
    } else if (entry.method === 8) {
      try {
        data = inflateRawSync(buffer.subarray(dataStart, dataEnd), {
          maxOutputLength: MAX_ARCHIVE_MEMBER_BYTES,
        });
      } catch (err) {
        throw new LoadSourceError(
          `zip 条目 ${entry.name} 解压失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      throw new LoadSourceError(`zip 条目 ${entry.name} 使用不支持的压缩方式 ${entry.method}`);
    }

    // 每个成员放进独立子目录：文件名保持原样（表名推导依赖它），目录结构由我们控制
    const memberDir = join(dir, `member-${members.length}`);
    mkdirSync(memberDir, { recursive: true, mode: 0o700 });
    const target = join(memberDir, base);
    writeFileSync(target, data);
    members.push({ path: target, innerName: entry.name });
  }

  if (members.length === 0) {
    const hint = skipped.length > 0 ? `（跳过：${skipped.slice(0, 5).join(", ")}）` : "";
    throw new LoadSourceError(
      `zip 内没有可加载的数据文件（支持 csv/tsv/json/parquet/xlsx）${hint}`,
    );
  }

  return { members, skipped, cleanup: () => removeArchiveDir(dir) };
}

function extractGz(filePath: string, dir: string): ArchiveExtraction {
  if (statSync(filePath).size > MAX_ARCHIVE_COMPRESSED_BYTES) {
    throw new LoadSourceError(
      `.gz 文件超过 ${formatFileSize(MAX_ARCHIVE_COMPRESSED_BYTES)}，请先解压后加载`,
    );
  }

  const innerName = basename(filePath).replace(/\.gz$/i, "");
  if (/\.tar$/i.test(innerName)) {
    throw new LoadSourceError("不支持 .tar.gz：请先解开 tar 归档，再加载其中的数据文件");
  }
  if (!isSupportedMemberName(innerName)) {
    throw new LoadSourceError(
      `.gz 解压后是 ${innerName}，不是可加载的数据文件（支持 csv/tsv/json/parquet/xlsx）`,
    );
  }

  let data: Buffer;
  try {
    data = gunzipSync(readFileSync(filePath), { maxOutputLength: MAX_ARCHIVE_MEMBER_BYTES });
  } catch (err) {
    throw new LoadSourceError(
      `.gz 解压失败：${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const target = join(dir, innerName);
  writeFileSync(target, data);
  return { members: [{ path: target, innerName }], skipped: [], cleanup: () => removeArchiveDir(dir) };
}

/** 解包单个压缩包到临时目录 */
export function extractArchive(filePath: string): ArchiveExtraction {
  if (!existsSync(filePath)) throw new LoadSourceError(`文件不存在: ${filePath}`);
  const dir = makeArchiveDir();
  try {
    return filePath.toLowerCase().endsWith(".zip")
      ? extractZip(filePath, dir)
      : extractGz(filePath, dir);
  } catch (err) {
    removeArchiveDir(dir);
    throw err;
  }
}

/** 解包后的输入文件（普通文件原样保留） */
export interface ResolvedInputFile {
  filePath: string;
  format: string;
  /** 压缩包内路径（用于回显，如 data.zip!a.csv） */
  origin?: string;
}

export interface ResolvedInputs {
  files: ResolvedInputFile[];
  cleanup: () => void;
}

/** 把输入路径里的 zip/gz 解包成普通文件；其余路径原样返回 */
export function resolveArchiveInputs(paths: string[], formatOverride?: string): ResolvedInputs {
  const cleanups: Array<() => void> = [];
  const files: ResolvedInputFile[] = [];
  for (const filePath of paths) {
    if (!isArchivePath(filePath)) {
      files.push({ filePath, format: detectFormat(filePath, formatOverride) });
      continue;
    }
    const extracted = extractArchive(filePath);
    cleanups.push(extracted.cleanup);
    for (const member of extracted.members) {
      files.push({
        filePath: member.path,
        format: detectFormat(member.path, formatOverride),
        origin: `${filePath}!${member.innerName}`,
      });
    }
  }
  return {
    files,
    cleanup: () => {
      for (const fn of cleanups) fn();
    },
  };
}

// ============================================================================
// v0.23 W-8：JSON flatten（单层对象 + 单层标量数组）
// ============================================================================

/** flatten 结果摘要（回显给用户） */
export interface JsonFlattenSummary {
  columns: string[];
  sourceRecords: number;
  outputRows: number;
  /** 被展开成多行的数组字段 */
  explodedColumn?: string;
  /** 空数组导致整条记录被丢弃的数量 */
  skippedEmptyArrays: number;
}

export interface JsonFlattenOutput {
  path: string;
  summary: JsonFlattenSummary;
  preview: Array<Record<string, unknown>>;
  cleanup: () => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonScalar(value: unknown): boolean {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

function parseJsonRecords(text: string, filePath: string): unknown[] {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".jsonl" || ext === ".ndjson") {
    return text
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0)
      .map((line, index) => {
        try {
          return JSON.parse(line);
        } catch {
          throw new LoadSourceError(`JSON Lines 第 ${index + 1} 行不是合法 JSON`);
        }
      });
  }
  try {
    return [JSON.parse(text)];
  } catch (err) {
    throw new LoadSourceError(
      `JSON 解析失败：${err instanceof Error ? err.message : String(err)}（flatten 需要标准 JSON 文件）`,
    );
  }
}

/**
 * 把 JSON 展开成扁平 NDJSON 临时文件。
 *
 * 支持：
 * - 顶层对象或对象数组
 * - 一层嵌套对象 → `a.b` 列
 * - 单个标量数组字段 → 逐元素展开成多行
 *
 * 拒绝：更深层嵌套、数组元素是对象、同一条记录含多个数组字段。
 */
export function flattenJsonToNdjson(filePath: string): JsonFlattenOutput {
  const size = statSync(filePath).size;
  if (size > MAX_JSON_FLATTEN_BYTES) {
    throw new LoadSourceError(
      `JSON 文件超过 ${formatFileSize(MAX_JSON_FLATTEN_BYTES)}，无法 flatten，请先切分文件`,
    );
  }

  const parsed = parseJsonRecords(readFileSync(filePath, "utf-8"), filePath);
  const root = parsed.length === 1 ? parsed[0] : parsed;
  const records = Array.isArray(root) ? root : [root];
  if (records.length === 0) {
    throw new LoadSourceError("JSON 数组为空，没有可加载的记录");
  }
  if (!records.every((record) => isPlainObject(record))) {
    throw new LoadSourceError("flatten 要求 JSON 是对象或对象数组（发现标量或数组元素）");
  }

  // 第一遍：校验结构、收集列与数组字段
  const columns: string[] = [];
  const seen = new Set<string>();
  const addColumn = (name: string) => {
    if (!seen.has(name)) {
      seen.add(name);
      columns.push(name);
    }
  };
  let explodedColumn: string | undefined;

  for (const record of records as Array<Record<string, unknown>>) {
    const localArrays: string[] = [];
    for (const [key, value] of Object.entries(record)) {
      if (Array.isArray(value)) {
        if (value.some((item) => !isJsonScalar(item))) {
          throw new LoadSourceError(
            `字段 ${key} 的数组元素是对象/数组（复杂嵌套），暂不支持 flatten；请先拍平数据`,
          );
        }
        localArrays.push(key);
        addColumn(key);
        continue;
      }
      if (isPlainObject(value)) {
        for (const [subKey, subValue] of Object.entries(value)) {
          const path = `${key}.${subKey}`;
          if (!isJsonScalar(subValue)) {
            throw new LoadSourceError(
              `JSON 嵌套过深：${path} 仍是对象/数组；flatten 只展开一层对象和单层标量数组`,
            );
          }
          if (path === key) {
            throw new LoadSourceError(`JSON 字段名冲突：${path}`);
          }
          addColumn(path);
        }
        continue;
      }
      addColumn(key);
    }

    if (localArrays.length > 1) {
      throw new LoadSourceError(
        `记录同时含多个数组字段（${localArrays.join("、")}），展开会产生笛卡尔积；请先拆分数据`,
      );
    }
    const arrayKey = localArrays[0];
    if (arrayKey !== undefined) {
      if (explodedColumn === undefined) explodedColumn = arrayKey;
      else if (explodedColumn !== arrayKey) {
        throw new LoadSourceError(
          `数组字段不一致（${explodedColumn} vs ${arrayKey}），flatten 要求所有记录的数组字段同名`,
        );
      }
    }
  }

  // 第二遍：展开写 NDJSON
  const lines: string[] = [];
  const preview: Array<Record<string, unknown>> = [];
  let outputRows = 0;
  let skippedEmptyArrays = 0;

  for (const record of records as Array<Record<string, unknown>>) {
    const flat: Record<string, unknown> = {};
    let items: unknown[] | undefined;
    for (const [key, value] of Object.entries(record)) {
      if (Array.isArray(value)) {
        if (key === explodedColumn) items = value;
        continue;
      }
      if (isPlainObject(value)) {
        for (const [subKey, subValue] of Object.entries(value)) {
          flat[`${key}.${subKey}`] = subValue;
        }
        continue;
      }
      flat[key] = value ?? null;
    }

    if (explodedColumn !== undefined && items !== undefined) {
      if (items.length === 0) {
        skippedEmptyArrays++;
        continue;
      }
      for (const item of items) {
        const row = { ...flat, [explodedColumn]: item };
        outputRows++;
        if (outputRows > MAX_JSON_FLATTEN_ROWS) {
          throw new LoadSourceError(
            `flatten 展开后超过 ${MAX_JSON_FLATTEN_ROWS} 行，请先聚合或切分数据`,
          );
        }
        lines.push(JSON.stringify(row));
        if (preview.length < JSON_FLATTEN_PREVIEW_ROWS) preview.push(row);
      }
      continue;
    }

    outputRows++;
    if (outputRows > MAX_JSON_FLATTEN_ROWS) {
      throw new LoadSourceError(
        `flatten 展开后超过 ${MAX_JSON_FLATTEN_ROWS} 行，请先聚合或切分数据`,
      );
    }
    lines.push(JSON.stringify(flat));
    if (preview.length < JSON_FLATTEN_PREVIEW_ROWS) preview.push(flat);
  }

  const outPath = join(tmpdir(), `pi-data-agent_flatten_${Date.now()}_${randomUUID().slice(0, 8)}.jsonl`);
  writeFileSync(outPath, lines.join("\n"), "utf-8");

  return {
    path: outPath,
    preview,
    summary: {
      columns,
      sourceRecords: records.length,
      outputRows,
      explodedColumn,
      skippedEmptyArrays,
    },
    cleanup: () => {
      try {
        unlinkSync(outPath);
      } catch {
        // 清理失败不影响主流程
      }
    },
  };
}

/**
 * 将 Excel 文件的指定 sheet 转换为临时 CSV，复用 CSV 加载路径。
 *
 * 防护：
 * - 总 cell 数 > 5×10⁶ 拒绝（防 zip bomb）
 * - 转换后 CSV 文本 > 200MB 拒绝
 * - 解析失败给出人话提示（伪装文件、损坏文件）
 */
function prepareExcelSource(filePath: string, sheetName?: string): ExcelSource {
  // 文件头校验：SheetJS 对纯文本会回退成 CSV 解析（静默产出错误数据），
  // 因此先验 magic bytes——xlsx 是 zip 容器（PK\x03\x04），老 .xls 是 OLE2（D0 CF 11 E0）
  const magic = readMagicBytes(filePath, 8);
  const isZipContainer = !!magic && magic[0] === 0x50 && magic[1] === 0x4b;
  const isOle2 = !!magic && magic[0] === 0xd0 && magic[1] === 0xcf && magic[2] === 0x11 && magic[3] === 0xe0;
  if (!isZipContainer && !isOle2) {
    throw new LoadSourceError(
      "文件不是有效的 Excel 文件（文件头校验失败），可能只是改了扩展名的文本/CSV。"
    );
  }

  let workbook: XLSX.WorkBook;
  try {
    const buffer = statSync(filePath) && readExcelBuffer(filePath);
    workbook = XLSX.read(buffer, { type: "buffer" });
  } catch (err) {
    throw new LoadSourceError(
      `文件可能不是有效的 Excel 文件（解析失败: ${err instanceof Error ? err.message : String(err)}）`
    );
  }

  const availableSheets = workbook.SheetNames;
  if (availableSheets.length === 0) {
    throw new LoadSourceError("Excel 文件中没有任何工作表。");
  }

  // cell 数防护（解析后基于 !ref 范围估算）
  let totalCells = 0;
  for (const name of availableSheets) {
    const ref = workbook.Sheets[name]?.["!ref"];
    if (!ref) continue;
    const range = XLSX.utils.decode_range(ref);
    totalCells += (range.e.r - range.s.r + 1) * (range.e.c - range.s.c + 1);
  }
  if (totalCells > MAX_EXCEL_CELLS) {
    throw new LoadSourceError(
      `Excel 文件过大（约 ${totalCells} 个单元格，上限 ${MAX_EXCEL_CELLS}），已拒绝加载以防资源耗尽。`
    );
  }

  // 选定 sheet：省略时取第一个
  const selectedSheet = sheetName ?? availableSheets[0];
  const sheet = workbook.Sheets[selectedSheet];
  if (!sheet) {
    const err = new LoadSourceError(
      `找不到工作表 "${sheetName}"。可用 sheet：${availableSheets.join(", ")}`
    );
    err.availableSheets = availableSheets;
    throw err;
  }

  const csvText = XLSX.utils.sheet_to_csv(sheet);
  if (!csvText.trim()) {
    throw new LoadSourceError(`工作表 "${selectedSheet}" 是空的，没有可加载的数据。`);
  }
  if (Buffer.byteLength(csvText, "utf-8") > MAX_EXCEL_CSV_BYTES) {
    throw new LoadSourceError(
      `工作表 "${selectedSheet}" 转换后超过 200MB，已拒绝加载以防资源耗尽。`
    );
  }

  const csvPath = join(tmpdir(), `pi-data-agent_xlsx_${Date.now()}_${randomUUID().slice(0, 8)}.csv`);
  writeFileSync(csvPath, csvText, "utf-8");

  return {
    kind: "excel",
    csvPath,
    availableSheets,
    selectedSheet,
    cleanup: () => {
      try { unlinkSync(csvPath); } catch { /* 清理失败不影响主流程 */ }
    },
  };
}

function readExcelBuffer(filePath: string): Buffer {
  return readFileSync(filePath);
}

/**
 * 准备加载源：Excel 走临时 CSV 转换，其余直接构造 DuckDB read 函数。
 *
 * 格式识别：扩展名优先，magic bytes（PK\x03\x04）兜底。
 */
function prepareLoadSource(
  filePath: string,
  format: string,
  sheetName?: string,
  readOptions?: ReadCsvOptions,
  encoding?: string,
  flatten?: boolean,
): ExcelSource | DirectSource {
  // v0.23 W-8：压缩包（共享入口只支持恰好一个可加载成员；多成员走 load_data 批量加载）
  if (isArchivePath(filePath)) {
    const extracted = extractArchive(filePath);
    try {
      if (extracted.members.length !== 1) {
        throw new LoadSourceError(
          `压缩包内有 ${extracted.members.length} 个可加载文件（支持一次加载一个）。` +
            "请用 load_data 的 file_path 传压缩包路径批量加载到同一张表。",
        );
      }
      const member = extracted.members[0];
      const inner = prepareLoadSource(
        member.path,
        detectFormat(member.path),
        sheetName,
        readOptions,
        encoding,
        flatten,
      );
      if (inner.kind === "excel") {
        return { ...inner, cleanup: () => { inner.cleanup(); extracted.cleanup(); } };
      }
      return {
        ...inner,
        cleanup: () => {
          inner.cleanup?.();
          extracted.cleanup();
        },
      };
    } catch (err) {
      extracted.cleanup();
      throw err;
    }
  }

  let effectiveFormat = format;

  // magic bytes 兜底：扩展名识别为 csv（含未知扩展名回退）但内容像 xlsx
  if (effectiveFormat === "csv" && existsSync(filePath)) {
    const magic = readMagicBytes(filePath);
    if (magic && looksLikeExcelBuffer(magic)) {
      effectiveFormat = "excel";
    }
  }

  if (effectiveFormat === "excel") {
    return prepareExcelSource(filePath, sheetName);
  }

  // v0.23 W-8：JSON flatten（嵌套对象压平 + 单层标量数组展开）
  if (effectiveFormat === "json" && flatten) {
    const flattened = flattenJsonToNdjson(filePath);
    return {
      kind: "direct",
      readSql: buildDuckDBReadSql(flattened.path, "json"),
      cleanup: flattened.cleanup,
      flatten: flattened.summary,
    };
  }

  // v0.23 W-6：CSV/TSV 编码探测与转码（BOM / GB18030 回退 / encoding 参数）
  if (effectiveFormat === "csv" || effectiveFormat === "tsv") {
    const encoded = prepareTextEncoding(filePath, encoding);
    if (encoded) {
      return {
        kind: "direct",
        readSql: buildDuckDBReadSql(encoded.path, effectiveFormat, readOptions),
        cleanup: encoded.cleanup,
        encodingUsed: encoded.encodingUsed,
      };
    }
  }

  return {
    kind: "direct",
    readSql: buildDuckDBReadSql(filePath, effectiveFormat, readOptions),
    encodingUsed: encoding ? normalizeEncodingLabel(encoding) : undefined,
  };
}

// ============================================================================
// 共享加载函数（A-2：load_data 工具与 Dashboard 上传自动加载共用）
// ============================================================================

/** loadFileIntoTable 选项 */
export interface LoadFileOptions {
  /** 数据文件路径 */
  filePath: string;
  /** 目标表名，省略时从文件名推导 */
  tableName?: string;
  /** 文件格式，省略时按扩展名自动检测 */
  format?: string;
  /** Excel 工作表名（仅 Excel），省略时取第一个 sheet */
  sheetName?: string;
  /** v0.23：文本编码（csv/tsv），省略时自动探测（BOM / UTF-8 / GB18030） */
  encoding?: string;
  /** v0.23 W-8：JSON 文件展开（一层嵌套对象 + 单层标量数组） */
  flatten?: boolean;
  /** read_csv_auto 逃生参数（仅 csv/tsv/Excel 临时 CSV 生效） */
  readOptions?: ReadCsvOptions;
  /** 建表执行的超时（毫秒）；省略时不设超时 */
  timeoutMs?: number;
}

/** loadFileIntoTable 钩子（静默字典生成、表卡片起草等） */
export interface LoadFileHooks {
  /** 数据字典管理器（可选，提供时静默生成/刷新字典） */
  dataDictionary?: Pick<DataDictionaryManager, "hasDictionary" | "ensureDictionary" | "refreshFingerprint"> | null;
  /** v0.10 A-3: 表卡片起草（可选；实现方内部 fire-and-forget + 失败静默）。
   *  v0.10.1 起默认调用方不再传入——仅保留机制供显式注入/测试 */
  tableCards?: {
    ensureCard: (tableName: string) => Promise<unknown>;
  } | null;
}

/** 加载失败结果 */
export interface LoadFileFailure {
  ok: false;
  /** 人话原因 */
  reason: string;
  availableSheets?: string[];
}

/** loadTableFast 返回的概览（附估算标记） */
type FastTableOverview = TableOverview & { rowCountEstimated?: boolean };

/** 加载成功结果 */
export interface LoadFileSuccess {
  ok: true;
  tableName: string;
  overview: FastTableOverview;
  /** 实际使用的格式（magic bytes 兜底后可能与传入不同） */
  format: string;
  /** Excel：全部 sheet 名 */
  availableSheets?: string[];
  /** Excel：实际加载的 sheet 名 */
  selectedSheet?: string;
  /** v0.23：文本编码（csv/tsv；自动探测或显式指定） */
  encodingUsed?: string;
  /** v0.23 W-8：JSON flatten 摘要 */
  flatten?: JsonFlattenSummary;
  /** 同名表已存在并被覆盖 */
  replaced: boolean;
  loadDurationMs: number;
  dictionaryGenerated: boolean;
}

export type LoadFileOutcome = LoadFileSuccess | LoadFileFailure;

/**
 * 将文件加载为 DuckDB 表（共享实现）。
 *
 * - 引擎错误（SQL 失败等）会抛出异常，由调用方决定重试/降级；
 *   Excel 解析类错误返回 { ok: false, reason }（确定性失败，不值得重试）。
 * - 临时 CSV 在加载完成后（无论成败）清理。
 * - 提供 dataDictionary 时静默生成/刷新字典（失败不影响加载结果）。
 */
export async function loadFileIntoTable(
  engine: DuckDBEngine,
  options: LoadFileOptions,
  hooks?: LoadFileHooks
): Promise<LoadFileOutcome> {
  const tableName = options.tableName || deriveTableName(options.filePath);
  const format = detectFormat(options.filePath, options.format);

  // F1: 文件不存在必须先行拦截——否则 readMagicBytes 静默返回 null，
  // Excel 分支会误报成「文件头校验失败（非 Excel）」
  if (!existsSync(options.filePath)) {
    return { ok: false, reason: `文件不存在: ${options.filePath}（请检查路径是否正确）` };
  }

  // 1. 准备源（Excel 解析失败 → 人话 reason，不抛异常）
  let source: ExcelSource | DirectSource;
  try {
    source = prepareLoadSource(
      options.filePath,
      format,
      options.sheetName,
      options.readOptions,
      options.encoding,
      options.flatten,
    );
  } catch (err) {
    if (err instanceof LoadSourceError) {
      return { ok: false, reason: err.message, availableSheets: err.availableSheets };
    }
    throw err;
  }

  const startTime = Date.now();
  const readPath = source.kind === "excel" ? source.csvPath : options.filePath;
  const safeTable = engine.quoteIdentifier(tableName);
  const loadSql = `CREATE OR REPLACE TABLE ${safeTable} AS SELECT * FROM ${source.kind === "excel" ? buildDuckDBReadSql(source.csvPath, "csv", options.readOptions) : source.readSql}`;

  try {
    // 2. 同名表检测（CREATE OR REPLACE 总是覆盖，标记是否发生了替换）
    let replaced = false;
    try {
      const existing = await engine.query(
        `SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = 'main' AND table_name = '${tableName.replace(/'/g, "''")}'`
      );
      replaced = Number(existing.rows[0]?.[0] ?? 0) > 0;
    } catch {
      // 检测失败不影响加载
    }

    // 3. 建表 + 快速概览
    await engine.exec(loadSql, options.timeoutMs);
    const overview = await engine.loadTableFast(tableName);

    // 4. 静默字典生成（best-effort）
    let dictGenerated = false;
    const dict = hooks?.dataDictionary;
    if (dict) {
      try {
        if (!dict.hasDictionary(tableName)) {
          await dict.ensureDictionary(tableName, engine);
          dictGenerated = true;
        }
        await dict.refreshFingerprint(tableName, engine);
      } catch (dictErr) {
        logger.warn(`Auto dictionary generation failed for ${tableName}:`, dictErr);
      }
    }

    // 5. v0.10 A-3: 表卡片起草（fire-and-forget：不阻塞、失败静默；
    //    同 fingerprint 卡片跳过，结构变化标 stale，新表 AI 起草或骨架卡）
    const tableCards = hooks?.tableCards;
    if (tableCards) {
      void tableCards
        .ensureCard(tableName)
        .catch((err) => logger.debug(`Table card draft skipped for ${tableName}:`, err));
    }

    return {
      ok: true,
      tableName,
      overview,
      format: source.kind === "excel" ? "excel" : format,
      availableSheets: source.kind === "excel" ? source.availableSheets : undefined,
      selectedSheet: source.kind === "excel" ? source.selectedSheet : undefined,
      encodingUsed: source.kind === "direct" ? source.encodingUsed : undefined,
      flatten: source.kind === "direct" ? source.flatten : undefined,
      replaced,
      loadDurationMs: Date.now() - startTime,
      dictionaryGenerated: dictGenerated,
    };
  } finally {
    source.cleanup?.();
  }
}

// ============================================================================
// v0.23 W-7：多文件 / append（列漂移拒绝）
// ============================================================================

export interface MultiFileLoadOptions {
  tableName: string;
  mode: "replace" | "append";
  timeoutMs?: number;
}

export interface MultiFileTableInfo {
  filePath: string;
  rowCount: number;
  columnCount: number;
}

export interface MultiFileLoadSuccess {
  ok: true;
  tableName: string;
  overview: FastTableOverview;
  mode: "replace" | "append";
  files: MultiFileTableInfo[];
  appendedRows: number;
  replaced: boolean;
  loadDurationMs: number;
  dictionaryGenerated: boolean;
  columns: Array<{ name: string; type: string }>;
  /** v0.23 W-8：JSON flatten 汇总（仅 flatten=true 时提供） */
  flatten?: JsonFlattenSummary;
}

export interface MultiFileLoadFailure {
  ok: false;
  reason: string;
  filePath?: string;
  diff?: string[];
}

export type MultiFileLoadOutcome = MultiFileLoadSuccess | MultiFileLoadFailure;

function schemaDiff(
  expected: Array<{ name: string; type: string }>,
  actual: Array<{ name: string; type: string }>,
): string[] {
  const exp = new Map(expected.map((c) => [c.name, c.type]));
  const act = new Map(actual.map((c) => [c.name, c.type]));
  const diff: string[] = [];
  for (const [name, type] of exp) {
    if (!act.has(name)) diff.push(`缺少列 ${name}`);
    else if (act.get(name) !== type) diff.push(`列 ${name} 类型 ${act.get(name)} ≠ ${type}`);
  }
  for (const name of act.keys()) {
    if (!exp.has(name)) diff.push(`多出列 ${name}`);
  }
  return diff;
}

/**
 * 把多个同构文件加载进同一张表。
 *
 * - 先全部加载到唯一临时表并校验列集合/类型，全部一致后才写目标表，避免部分写入。
 * - mode=append 且目标已存在 → `INSERT ... BY NAME` 追加；否则重建目标表。
 * - 列漂移返回 ok:false + diff，不落目标表。
 */
export async function loadFilesIntoTable(
  engine: DuckDBEngine,
  files: Array<{ filePath: string; format?: string; sheetName?: string; encoding?: string; flatten?: boolean; readOptions?: ReadCsvOptions }>,
  options: MultiFileLoadOptions,
  hooks?: LoadFileHooks,
): Promise<MultiFileLoadOutcome> {
  if (files.length === 0) return { ok: false, reason: "没有可加载的文件" };

  const start = Date.now();
  const staging: string[] = [];
  const infos: MultiFileTableInfo[] = [];
  const schemas: Array<Array<{ name: string; type: string }>> = [];
  const flattenSummaries: JsonFlattenSummary[] = [];

  try {
    // 1) 全部先落到临时表并收集 schema
    for (let index = 0; index < files.length; index++) {
      const file = files[index];
      const stagingName = `__pda_ingest_${randomUUID().replace(/-/g, "").slice(0, 10)}_${index}`;
      staging.push(stagingName);
      const outcome = await loadFileIntoTable(
        engine,
        {
          filePath: file.filePath,
          tableName: stagingName,
          format: file.format,
          sheetName: file.sheetName,
          encoding: file.encoding,
          flatten: file.flatten,
          readOptions: file.readOptions,
          timeoutMs: options.timeoutMs,
        },
        // 临时表不生成字典/卡片
        {},
      );
      if (!outcome.ok) {
        return { ok: false, reason: outcome.reason, filePath: file.filePath };
      }
      if (outcome.flatten) flattenSummaries.push(outcome.flatten);
      infos.push({
        filePath: file.filePath,
        rowCount: outcome.overview.rowCount,
        columnCount: outcome.overview.columnCount,
      });
      schemas.push(outcome.overview.columns.map((c) => ({ name: c.name, type: c.type })));
    }

    // 2) 文件之间必须同构
    const expected = schemas[0];
    for (let index = 1; index < schemas.length; index++) {
      const diff = schemaDiff(expected, schemas[index]);
      if (diff.length > 0) {
        return {
          ok: false,
          reason: `列漂移：文件 ${files[index].filePath} 与 ${files[0].filePath} 结构不一致`,
          filePath: files[index].filePath,
          diff,
        };
      }
    }

    // 3) append 时还要与目标表同构
    const existingTables = await engine.getTables();
    const targetExists = existingTables.includes(options.tableName);
    if (targetExists && options.mode === "append") {
      const targetSchema = await engine.getSchema(options.tableName);
      const diff = schemaDiff(
        expected,
        targetSchema.map((c) => ({ name: c.name, type: c.type })),
      );
      if (diff.length > 0) {
        return {
          ok: false,
          reason: `列漂移：目标表 ${options.tableName} 与输入文件结构不一致`,
          diff,
        };
      }
    }

    // 4) 写目标表
    const target = engine.quoteIdentifier(options.tableName);
    let appendedRows = 0;

    if (targetExists && options.mode === "append") {
      for (let index = 0; index < staging.length; index++) {
        const stagingRef = engine.quoteIdentifier(staging[index]);
        await engine.exec(`INSERT INTO ${target} BY NAME SELECT * FROM ${stagingRef}`, options.timeoutMs);
        appendedRows += infos[index].rowCount;
      }
    } else {
      const first = engine.quoteIdentifier(staging[0]);
      await engine.exec(`CREATE OR REPLACE TABLE ${target} AS SELECT * FROM ${first}`, options.timeoutMs);
      for (let index = 1; index < staging.length; index++) {
        const stagingRef = engine.quoteIdentifier(staging[index]);
        await engine.exec(`INSERT INTO ${target} BY NAME SELECT * FROM ${stagingRef}`, options.timeoutMs);
      }
      appendedRows = infos.slice(1).reduce((sum, info) => sum + Math.max(0, info.rowCount), 0);
    }

    const overview = await engine.loadTableFast(options.tableName);

    // 5) 字典（best-effort）
    let dictionaryGenerated = false;
    if (hooks?.dataDictionary) {
      try {
        if (!hooks.dataDictionary.hasDictionary(options.tableName)) {
          await hooks.dataDictionary.ensureDictionary(options.tableName, engine);
          dictionaryGenerated = true;
        }
        await hooks.dataDictionary.refreshFingerprint(options.tableName, engine);
      } catch (err) {
        logger.warn(`Auto dictionary generation failed for ${options.tableName}:`, err);
      }
    }

    return {
      ok: true,
      tableName: options.tableName,
      overview,
      mode: options.mode,
      files: infos,
      appendedRows,
      replaced: targetExists && options.mode === "replace",
      loadDurationMs: Date.now() - start,
      dictionaryGenerated,
      columns: expected,
      flatten: flattenSummaries.length > 0
        ? {
            columns: flattenSummaries[0].columns,
            sourceRecords: flattenSummaries.reduce((sum, item) => sum + item.sourceRecords, 0),
            outputRows: flattenSummaries.reduce((sum, item) => sum + item.outputRows, 0),
            explodedColumn: flattenSummaries[0].explodedColumn,
            skippedEmptyArrays: flattenSummaries.reduce((sum, item) => sum + item.skippedEmptyArrays, 0),
          }
        : undefined,
    };
  } finally {
    for (const name of staging) {
      try {
        await engine.exec(`DROP TABLE IF EXISTS ${engine.quoteIdentifier(name)}`);
      } catch {
        // 临时表清理失败不影响主结果
      }
    }
  }
}

// ============================================================================
// load_data 工具
// ============================================================================

export function createLoadDataTool(params: ToolRegisterParams): ToolDefinition {
  return {
    name: "load_data",
    label: "Load Data",
    description:
      "Load a data file (CSV/TSV/Parquet/JSON/Excel) into DuckDB as a queryable table. " +
      "file_path accepts a single path, a glob (data/*.csv), an array, or a .zip/.gz archive (unsafe ../ paths are rejected). " +
      "Multiple files must share the same schema. " +
      "mode=append inserts into an existing table (schema drift is rejected with a diff), default replace rebuilds it. " +
      "For Excel (.xlsx/.xls), sheet_name accepts a name, an array, or \"all\" (each sheet becomes <table>__<sheet>). " +
      "For CSV/TSV, encoding auto-detects BOM/UTF-8/GB18030; read_options passes read_csv_auto escape hatches. " +
      "For nested JSON, flatten=true expands one object level into a.b columns and explodes a single scalar array field. " +
      "Returns table overview with row count and column info.",
    parameters: LoadDataParams,
    execute: async (
      toolCallId: string,
      args: {
        file_path: string | string[];
        format?: string;
        mode?: "replace" | "append";
        table_name?: string;
        sheet_name?: string | string[];
        encoding?: string;
        flatten?: boolean;
        read_options?: ReadCsvOptions;
      },
      signal: AbortSignal | undefined,
      onUpdate: ((partialResult: AgentToolResult<unknown>) => void) | undefined,
      ctx: ExtensionContext
    ): Promise<AgentToolResult<unknown>> => {
      const rt = params.getRuntime();
      if (!rt?.engine) {
        return {
          content: [{ type: "text", text: "Error: DuckDB engine not available." }],
          details: { toolName: "load_data", error: "engine not available" },
        };
      }

      // 1. 解析参数（v0.23 W-7：单文件 / 数组 / glob；W-8：zip/gz 解包）
      const rawFiles = expandFilePaths(args.file_path);
      if (rawFiles.length === 0) {
        return {
          content: [{ type: "text", text: "Error: 没有匹配到可加载的文件（请检查路径或 glob）。" }],
          details: { toolName: "load_data", error: "no_files", input: args.file_path },
        };
      }

      let resolved: ResolvedInputs;
      try {
        resolved = resolveArchiveInputs(rawFiles, args.format);
      } catch (err) {
        if (err instanceof LoadSourceError) {
          return {
            content: [{ type: "text", text: `Load failed: ${err.message}` }],
            details: { toolName: "load_data", error: err.message, input: args.file_path },
          };
        }
        throw err;
      }

      try {
      const files = resolved.files.map((item) => item.filePath);
      const formatByPath = new Map(resolved.files.map((item) => [item.filePath, item.format]));
      const originByPath = new Map(
        resolved.files
          .filter((item) => item.origin !== undefined)
          .map((item) => [item.filePath, item.origin as string]),
      );
      const displaySources = files.map((file) => originByPath.get(file) ?? file);
      const formatFor = (filePath: string) =>
        args.format ? detectFormat(filePath, args.format) : (formatByPath.get(filePath) ?? detectFormat(filePath));
      const primaryFile = files[0];
      const format = formatFor(primaryFile);
      const tableName = args.table_name || deriveTableName(primaryFile);
      const mode = args.mode ?? "replace";
      const singleSheetName = Array.isArray(args.sheet_name) ? args.sheet_name[0] : args.sheet_name;

      // 2. 安全检查（路径 + SQL）。安全路径必须用原始输入（压缩包路径在用户白名单内，
      //    解包出的临时文件在 tmpdir 里，不应拿来做白名单判定）。
      //    SQL 预览用原始路径，仅做模式匹配。
      const sql = `CREATE OR REPLACE TABLE ${tableName} AS SELECT * FROM ${buildDuckDBReadSql(rawFiles[0], format === "excel" ? "csv" : format, args.read_options)}`;
      // v0.30：建表走 checkTableBuild —— 路径白名单 + 建表体只读，但不要求交互确认。
      // 原因见 security.ts 的同名方法注释：headless 下 ctx.ui 是 no-op，confirm() 恒 false，
      // 用通用写操作门会让每一次 load 都被静默取消（评测实测 9/9）。
      const check = rt.security.checkTableBuild({ filePath: rawFiles[0], sql });
      if (check.action === "block") {
        return {
          content: [{ type: "text", text: `Security blocked: ${check.reason}` }],
          details: { toolName: "load_data", blocked: true, reason: check.reason },
        };
      }
      if (check.action === "confirm") {
        const gate = resolveConfirmGate(check.confirmMessage!, {
          autoConfirmWrite: rt.config.autoConfirmWrite,
          hasUi: ctx.hasUI,
        });
        if (gate.action === "block") {
          return {
            content: [{ type: "text", text: `Security blocked: ${gate.reason}` }],
            details: { toolName: "load_data", blocked: true, reason: gate.reason },
          };
        }
        if (gate.action === "confirm") {
          const confirmed = await ctx.ui.confirm("Load Data", gate.confirmMessage, { timeout: 30000 });
          if (!confirmed) {
            return {
              content: [{ type: "text", text: "Operation cancelled by user." }],
              details: { toolName: "load_data", cancelled: true },
            };
          }
        }
      }

      // 2.5. 文件大小检查
      let fileSize: number | undefined;
      let fileSizeFormatted: string | undefined;
      try {
        if (existsSync(rawFiles[0])) {
          const stats = statSync(rawFiles[0]);
          fileSize = stats.size;
          fileSizeFormatted = formatFileSize(fileSize);

          // 大文件确认门同样 fail-closed（v0.11 S-1）
          if (fileSize > LARGE_FILE_THRESHOLD) {
            const confirmMsg =
              `文件大小: ${fileSizeFormatted}\n\n` +
              `大文件加载可能消耗大量内存和磁盘空间，且耗时较长。\n` +
              `建议确认文件内容正确后再加载。\n\n` +
              `是否继续加载？`;
            const gate = resolveConfirmGate(confirmMsg, {
              autoConfirmWrite: rt.config.autoConfirmWrite,
              hasUi: ctx.hasUI,
            });
            if (gate.action === "block") {
              return {
                content: [{ type: "text", text: `Security blocked: ${gate.reason}` }],
                details: { toolName: "load_data", blocked: true, reason: gate.reason, fileSize, fileSizeFormatted },
              };
            }
            if (gate.action === "confirm") {
              const confirmed = await ctx.ui.confirm("Large File Warning", gate.confirmMessage, { timeout: 60000 });
              if (!confirmed) {
                return {
                  content: [{ type: "text", text: "Operation cancelled by user (large file)." }],
                  details: { toolName: "load_data", cancelled: true, fileSize, fileSizeFormatted },
                };
              }
            }
          }

          // 进度提示
          if (onUpdate && fileSizeFormatted) {
            onUpdate({
              content: [{ type: "text", text: `Loading ${format === "excel" ? "EXCEL" : format.toUpperCase()} file (${fileSizeFormatted})...` }],
              details: { toolName: "load_data", loading: true, fileSize, fileSizeFormatted },
            });
          }
        }
      } catch {
        // 文件状态检查失败不影响加载流程
      }

      // 2.5 多文件 / append（v0.23 W-7）
      const asksMultipleSheets =
        args.sheet_name === "all" ||
        (Array.isArray(args.sheet_name) && args.sheet_name.length > 1);
      if (asksMultipleSheets && files.length > 1) {
        return {
          content: [{ type: "text", text: "Error: 多文件与多 sheet 组合暂不支持。请先按 sheet 分别加载，或合并文件后重试。" }],
          details: { toolName: "load_data", error: "unsupported_combo", files },
        };
      }

      if (files.length > 1 || mode === "append") {
        // 安全：逐个原始输入过路径/SQL 检查（v0.30：建表用 checkTableBuild，不要求交互确认）
        let securityConfirm: string | null = null;
        for (const file of rawFiles) {
          const previewFormat = args.format ? detectFormat(file, args.format) : detectFormat(file);
          const previewSql = `CREATE OR REPLACE TABLE ${tableName} AS SELECT * FROM ${buildDuckDBReadSql(file, previewFormat === "excel" ? "csv" : previewFormat, args.read_options)}`;
          const check = rt.security.checkTableBuild({ filePath: file, sql: previewSql });
          if (check.action === "block") {
            return {
              content: [{ type: "text", text: `Security blocked: ${check.reason}` }],
              details: { toolName: "load_data", blocked: true, reason: check.reason, file },
            };
          }
          if (check.action === "confirm" && !securityConfirm) {
            securityConfirm = check.confirmMessage ?? "需要确认写操作";
          }
        }
        if (securityConfirm) {
          const gate = resolveConfirmGate(securityConfirm, {
            autoConfirmWrite: rt.config.autoConfirmWrite,
            hasUi: ctx.hasUI,
          });
          if (gate.action === "block") {
            return {
              content: [{ type: "text", text: `Security blocked: ${gate.reason}` }],
              details: { toolName: "load_data", blocked: true, reason: gate.reason },
            };
          }
          if (gate.action === "confirm") {
            const confirmed = await ctx.ui.confirm("Load Data", gate.confirmMessage, { timeout: 30000 });
            if (!confirmed) {
              return {
                content: [{ type: "text", text: "Operation cancelled by user." }],
                details: { toolName: "load_data", cancelled: true },
              };
            }
          }
        }

        // 大文件确认（取最大原始输入）
        let largestSize = 0;
        let largestPath = "";
        for (const file of rawFiles) {
          try {
            const size = statSync(file).size;
            if (size > largestSize) {
              largestSize = size;
              largestPath = file;
            }
          } catch {
            // 文件状态失败由加载阶段报错
          }
        }
        if (largestSize > LARGE_FILE_THRESHOLD) {
          const message =
            `最大文件 ${largestPath} 约 ${formatFileSize(largestSize)}，批量加载可能消耗大量内存/磁盘，是否继续？`;
          const gate = resolveConfirmGate(message, {
            autoConfirmWrite: rt.config.autoConfirmWrite,
            hasUi: ctx.hasUI,
          });
          if (gate.action === "block") {
            return {
              content: [{ type: "text", text: `Security blocked: ${gate.reason}` }],
              details: { toolName: "load_data", blocked: true, reason: gate.reason, fileSize: largestSize },
            };
          }
          if (gate.action === "confirm") {
            const confirmed = await ctx.ui.confirm("Large File Warning", gate.confirmMessage, { timeout: 60000 });
            if (!confirmed) {
              return {
                content: [{ type: "text", text: "Operation cancelled by user (large file)." }],
                details: { toolName: "load_data", cancelled: true, fileSize: largestSize },
              };
            }
          }
        }

        const outcome = await loadFilesIntoTable(
          rt.engine!,
          files.map((file) => ({
            filePath: file,
            format: formatFor(file),
            sheetName: singleSheetName,
            encoding: args.encoding,
            flatten: args.flatten,
            readOptions: args.read_options,
          })),
          { tableName, mode, timeoutMs: rt.config.localQueryTimeoutMs },
          { dataDictionary: rt.dataDictionary },
        );

        if (!outcome.ok) {
          const diffText = outcome.diff && outcome.diff.length > 0
            ? `\n列差异：\n${outcome.diff.map((line) => `  - ${line}`).join("\n")}`
            : "";
          return {
            content: [{ type: "text", text: `Load failed: ${outcome.reason}${diffText}` }],
            details: {
              toolName: "load_data",
              error: outcome.reason,
              filePath: outcome.filePath,
              diff: outcome.diff,
            },
          };
        }

        if (rt.explore) void rt.explore.maybeGenerate(rt.engine, "load_data");

        const rows = outcome.overview.rowCount;
        const rowDisplay = outcome.overview.rowCountEstimated ? `~${rows}` : String(rows);
        const action = mode === "append" ? `append（新增 ${outcome.appendedRows} 行）` : "replace";
        const fileLines = outcome.files
          .map((item) => `- ${originByPath.get(item.filePath) ?? item.filePath}：${item.rowCount} 行`)
          .join("\n");
        const flattenNote = outcome.flatten
          ? `\nFlattened ${outcome.flatten.sourceRecords} JSON 记录 → ${outcome.flatten.outputRows} 行` +
            (outcome.flatten.explodedColumn ? `（数组字段 ${outcome.flatten.explodedColumn} 已展开）` : "") +
            (outcome.flatten.skippedEmptyArrays > 0 ? `，跳过 ${outcome.flatten.skippedEmptyArrays} 条空数组记录` : "") +
            `\n列：${outcome.flatten.columns.join(", ")}`
          : "";
        return {
          content: [{
            type: "text",
            text:
              `Loaded ${outcome.files.length} file(s) into "${tableName}" (${action}): ` +
              `${rowDisplay} rows, ${outcome.overview.columnCount} columns\n\n${fileLines}${flattenNote}`,
          }],
          details: {
            toolName: "load_data",
            tableName: outcome.tableName,
            rowCount: outcome.overview.rowCount,
            rowCountEstimated: outcome.overview.rowCountEstimated,
            columnCount: outcome.overview.columnCount,
            columns: outcome.overview.columns,
            source: displaySources,
            files: outcome.files,
            mode,
            appendedRows: outcome.appendedRows,
            replaced: outcome.replaced,
            dictionaryGenerated: outcome.dictionaryGenerated,
            loadDurationMs: outcome.loadDurationMs,
            flatten: outcome.flatten,
          },
        };
      }

      // 3. 多 Sheet Excel（v0.23 W-6）：sheet_name 为数组或 "all" 时逐 sheet 建表
      const wantsMultipleSheets =
        format === "excel" &&
        args.sheet_name !== undefined &&
        (args.sheet_name === "all" || (Array.isArray(args.sheet_name) && args.sheet_name.length > 1));

      if (wantsMultipleSheets) {
        try {
          const sheets = args.sheet_name === "all"
            ? listExcelSheets(primaryFile)
            : [...new Set((args.sheet_name as string[]).map((name) => name.trim()).filter(Boolean))];

          if (sheets.length === 0) {
            return {
              content: [{ type: "text", text: "Error: 没有可加载的 sheet。" }],
              details: { toolName: "load_data", error: "no_sheets", source: primaryFile },
            };
          }
          if (sheets.length > 20) {
            return {
              content: [{ type: "text", text: `Error: 请求加载 ${sheets.length} 个 sheet，超过上限 20。请缩小范围。` }],
              details: { toolName: "load_data", error: "too_many_sheets", sheets },
            };
          }
          if (sheets.length > 5) {
            const message = `将加载 ${sheets.length} 个 sheet 为独立表：${sheets.join("、")}。sheet 较多会建多张表并生成字典，是否继续？`;
            const gate = resolveConfirmGate(message, {
              autoConfirmWrite: rt.config.autoConfirmWrite,
              hasUi: ctx.hasUI,
            });
            if (gate.action === "block") {
              return {
                content: [{ type: "text", text: `Security blocked: ${gate.reason}` }],
                details: { toolName: "load_data", blocked: true, reason: gate.reason, sheets },
              };
            }
            if (gate.action === "confirm") {
              const confirmed = await ctx.ui.confirm("Multi-sheet Load", gate.confirmMessage, { timeout: 30000 });
              if (!confirmed) {
                return {
                  content: [{ type: "text", text: "Operation cancelled by user (multi-sheet)." }],
                  details: { toolName: "load_data", cancelled: true, sheets },
                };
              }
            }
          }

          const used = new Set<string>();
          const tables: Array<{
            tableName: string;
            sheetName: string;
            rowCount: number;
            columnCount: number;
            replaced: boolean;
          }> = [];

          for (const sheet of sheets) {
            const target = sheetTableName(tableName, sheet, used);
            const outcome = await loadFileIntoTable(
              rt.engine!,
              {
                filePath: primaryFile,
                tableName: target,
                format: args.format,
                sheetName: sheet,
                encoding: args.encoding,
                readOptions: args.read_options,
                timeoutMs: rt.config.localQueryTimeoutMs,
              },
              { dataDictionary: rt.dataDictionary },
            );
            if (!outcome.ok) {
              return {
                content: [{
                  type: "text",
                  text: `Load failed on sheet "${sheet}": ${outcome.reason}` +
                    (outcome.availableSheets ? `\nAvailable sheets: ${outcome.availableSheets.join(", ")}` : ""),
                }],
                details: {
                  toolName: "load_data",
                  error: outcome.reason,
                  sheet,
                  availableSheets: outcome.availableSheets,
                  loadedTables: tables,
                },
              };
            }
            tables.push({
              tableName: outcome.tableName,
              sheetName: outcome.selectedSheet ?? sheet,
              rowCount: outcome.overview.rowCount,
              columnCount: outcome.overview.columnCount,
              replaced: outcome.replaced,
            });
          }

          if (rt.explore) void rt.explore.maybeGenerate(rt.engine, "load_data");

          const lines = tables
            .map((t) => `- ${t.tableName}（sheet "${t.sheetName}"）：${t.rowCount} 行，${t.columnCount} 列`)
            .join("\n");
          return {
            content: [{
              type: "text",
              text: `Loaded ${tables.length} sheets from ${primaryFile}:\n${lines}`,
            }],
            details: {
              toolName: "load_data",
              multiSheet: true,
              tables,
              availableSheets: sheets,
              source: displaySources,
              format: "excel",
              fileSize,
              fileSizeFormatted,
            },
          };
        } catch (err) {
          if (err instanceof LoadSourceError) {
            return {
              content: [{ type: "text", text: `Load failed: ${err.message}` }],
              details: {
                toolName: "load_data",
                error: err.message,
                availableSheets: err.availableSheets,
              },
            };
          }
          return {
            content: [{ type: "text", text: `Load failed: ${err instanceof Error ? err.message : String(err)}` }],
            details: { toolName: "load_data", error: String(err) },
          };
        }
      }

      // 4. 加载数据（带错误恢复，共享实现）
      const loadStartTime = Date.now();

      const recovery = await executeWithRecovery(
        async () => {
          const outcome = await loadFileIntoTable(
            rt.engine!,
            {
              filePath: primaryFile,
              tableName,
              format: args.format,
              sheetName: singleSheetName,
              encoding: args.encoding,
              flatten: args.flatten,
              readOptions: args.read_options,
              timeoutMs: rt.config.localQueryTimeoutMs,
            },
            {
              dataDictionary: rt.dataDictionary,
              // v0.10.1: 不再在加载成功后 fire-and-forget 起草表卡片（AI 入口撤除）；
              // LoadFileHooks.tableCards 机制保留供显式传入，骨架卡兜底由 get_table_card 负责
            },
          );

          if (!outcome.ok) {
            // Excel 解析失败等确定性错误：直接作为结果返回（不值得重试）
            return {
              skipped: true as const,
              outcome,
            };
          }

          const overview = outcome.overview;
          const colList = overview.columns.map((c: { name: string; type: string }) => `${c.name} (${c.type})`).join(", ");

          const dictNote = outcome.dictionaryGenerated
            ? "\n\n⚠ Field semantics are AI-inferred (not yet confirmed). Run describe_data to review and confirm."
            : "";

          const loadDurationMs = Date.now() - loadStartTime;
          const sizeInfo = fileSizeFormatted ? `, ${fileSizeFormatted}` : '';
          const durationInfo = loadDurationMs > 1000
            ? `, ${((loadDurationMs) / 1000).toFixed(1)}s`
            : `, ${loadDurationMs}ms`;

          // 行数显示：估算值加 ~ 前缀，未知显示 "unknown"
          const rowCountDisplay = overview.rowCountEstimated
            ? (overview.rowCount >= 0 ? `~${overview.rowCount}` : "unknown")
            : String(overview.rowCount);

          const flattenNote = outcome.flatten
            ? `\nFlattened ${outcome.flatten.sourceRecords} JSON 记录 → ${outcome.flatten.outputRows} 行` +
              (outcome.flatten.explodedColumn ? `（数组字段 ${outcome.flatten.explodedColumn} 已展开）` : "") +
              (outcome.flatten.skippedEmptyArrays > 0 ? `，跳过 ${outcome.flatten.skippedEmptyArrays} 条空数组记录` : "")
            : "";

          // sheet 信息（仅 Excel）
          const sheetNote = outcome.availableSheets && outcome.availableSheets.length > 1
            ? `\nSheets: ${outcome.availableSheets.join(", ")}（当前: ${outcome.selectedSheet}，可用 sheet_name 参数换表重载）`
            : "";

          // 4. 数据体检卡（best-effort，失败静默跳过，不影响加载结果）
          let profileCard = "";
          let dataProfile: TableProfile | undefined;
          try {
            const profile = await profileTable(rt.engine!, tableName, {
              estimatedRowCount: overview.rowCount,
            });
            profileCard = `\n\n${formatProfileCard(profile)}`;
            dataProfile = profile;
          } catch (profileErr) {
            logger.debug(`Data profile skipped for ${tableName}:`, profileErr);
          }

          return {
            skipped: false as const,
            outcome,
            content: [{
              type: "text",
              text: `Loaded "${tableName}": ${rowCountDisplay} rows, ${overview.columnCount} columns${sizeInfo}${durationInfo}\n\nColumns: ${colList}${sheetNote}${flattenNote}${dictNote}${profileCard}`,
            }],
            details: {
              toolName: "load_data",
              tableName: overview.name,
              rowCount: overview.rowCount,
              rowCountEstimated: overview.rowCountEstimated,
              columnCount: overview.columnCount,
              columns: overview.columns,
              source: displaySources,
              format: outcome.format,
              selectedSheet: outcome.selectedSheet,
              availableSheets: outcome.availableSheets,
              encodingUsed: outcome.encodingUsed,
              flatten: outcome.flatten,
              replaced: outcome.replaced,
              dictionaryGenerated: outcome.dictionaryGenerated,
              dataProfile,
              fileSize,
              fileSizeFormatted,
              loadDurationMs: outcome.loadDurationMs,
            },
          };
        },
        {},
        {
          sql,
          tableName,
          engine: rt.engine,
          toolName: "load_data",
        },
        onUpdate ? (msg: string) => onUpdate({ content: [{ type: "text", text: msg }], details: { recoveryUpdate: true } }) : undefined
      );

      // Excel 解析失败等：直接返回人话错误（不走重试结果格式）
      const recoveryResult = recovery.result as { skipped?: boolean; outcome?: LoadFileFailure } | undefined;
      if (recoveryResult?.skipped && recoveryResult.outcome && !recoveryResult.outcome.ok) {
        const failure = recoveryResult.outcome;
        const sheetHint = failure.availableSheets && failure.availableSheets.length > 0
          ? `\nAvailable sheets: ${failure.availableSheets.join(", ")}`
          : "";
        return {
          content: [{ type: "text", text: `Load failed: ${failure.reason}${sheetHint}` }],
          details: { toolName: "load_data", error: failure.reason, availableSheets: failure.availableSheets },
        };
      }

      // v0.20: 建表成功后触发自动探索（后台，不阻塞本次工具返回）
      if (rt.explore) void rt.explore.maybeGenerate(rt.engine, "load_data");

      return recoveryResultToToolResult(recovery, "load_data");
      } finally {
        // v0.23 W-8：解包出的临时文件无论成败都在这里清理
        resolved.cleanup();
      }
    },
  };
}
