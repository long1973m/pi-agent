/**
 * v0.20 — 数据关系推断与 Mermaid ER 生成
 *
 * 现实约束（2026-10-31 实测）：ATTACH 进 DuckDB 的 SQLite/MySQL 外键在
 * information_schema 与 duckdb_constraints() 里都拿不到。因此关系来源分三级：
 * - constraint：预留（当前探测恒为空）
 * - inferred：命名 + 类型推断，标注置信度
 * - confirmed：用户在面板确认
 *
 * 推断是「提议」，图里用虚线语义（标签加「推断」）表达，用户可确认或删除。
 */

import type {
  ExplorationTable,
  Relation,
  RelationEndpoint,
  RelationEntity,
  RelationSource,
  RejectedRelation,
} from "./types.js";
import { pickPrimaryKey, hasMeasure, isNumericType } from "./roles.js";

/** 单次最多保留的关系数（防止大库图爆炸） */
const MAX_RELATIONS = 40;

/** 每张实体最多展示的列数 */
const MAX_COLUMNS_PER_ENTITY = 15;

/** 外键列名：只认 xxx_id / xxx_key（裸 id 是主键，不推向别的表） */
const FOREIGN_KEY_NAME = /^(.+?)_(id|key)$/i;

/** 从表名取候选：保留原样，去掉常见数仓前缀 */
function candidateNames(tableName: string): string[] {
  const lower = tableName.toLowerCase();
  const stripped = lower.replace(/^(dim|fact|tbl|t)_/, "");
  return [lower, stripped].filter((name, index, all) => name.length > 0 && all.indexOf(name) === index);
}

/** 简易单复数：users → user、user → users */
function singularize(name: string): string {
  if (name.endsWith("ies")) return `${name.slice(0, -3)}y`;
  if (name.endsWith("ses") || name.endsWith("xes") || name.endsWith("ches") || name.endsWith("shes")) {
    return name.slice(0, -2);
  }
  if (name.endsWith("s") && name.length > 1) return name.slice(0, -1);
  return name;
}

function pluralize(name: string): string {
  if (name.endsWith("y")) return `${name.slice(0, -1)}ies`;
  if (name.endsWith("s") || name.endsWith("x") || name.endsWith("ch") || name.endsWith("sh")) return `${name}es`;
  return `${name}s`;
}

/** 类型族：数值 / 字符串 / 其他（跨族不推送） */
function typeFamily(type: string): "numeric" | "text" | "other" {
  if (isNumericType(type)) return "numeric";
  const normalized = type.toUpperCase();
  if (normalized === "VARCHAR" || normalized === "UUID" || normalized === "JSON") return "text";
  return "other";
}

/** 为一张表选出「被引用列」：优先 id，其次第一个 key 列 */
function targetColumn(table: ExplorationTable): string | null {
  const exactId = table.columns.find((column) => column.name.toLowerCase() === "id");
  if (exactId) return exactId.name;
  const keyColumn = table.columns.find((column) => column.role === "key");
  return keyColumn ? keyColumn.name : null;
}

function relationId(from: RelationEndpoint, to: RelationEndpoint): string {
  return `${from.table}.${from.column}->${to.table}.${to.column}`;
}

/**
 * 探测真外键（当前恒为空，保留通路以便后续接 MySQL 元数据）。
 * 返回空数组而不是抛错，调用方无需分支。
 */
export function probeRelations(): Relation[] {
  return [];
}

/** 命名 + 类型推断关系 */
export function inferRelations(tables: ExplorationTable[]): Relation[] {
  const byName = new Map<string, ExplorationTable>();
  for (const table of tables) {
    for (const name of candidateNames(table.displayName)) {
      if (!byName.has(name)) byName.set(name, table);
    }
  }

  const relations: Relation[] = [];
  const seen = new Set<string>();

  for (const source of tables) {
    const sourcePk = new Set(pickPrimaryKey(source.columns));
    for (const column of source.columns) {
      const match = column.name.match(FOREIGN_KEY_NAME);
      if (!match) continue;
      const refBase = match[1].toLowerCase();

      const target = byName.get(refBase)
        ?? byName.get(pluralize(refBase))
        ?? byName.get(singularize(refBase));
      if (!target) continue;
      if (target.name === source.name && column.name === targetColumn(target)) continue;

      const targetCol = targetColumn(target);
      if (!targetCol) continue;

      const targetType = target.columns.find((c) => c.name === targetCol)?.type ?? "";
      if (typeFamily(column.type) !== typeFamily(targetType)) continue;
      if (typeFamily(column.type) === "other") continue;

      const from: RelationEndpoint = { table: source.displayName, column: column.name };
      const to: RelationEndpoint = { table: target.displayName, column: targetCol };
      const id = relationId(from, to);
      if (seen.has(id)) continue;
      seen.add(id);

      const targetName = target.displayName.toLowerCase();
      const exactName = targetName === refBase || targetName === pluralize(refBase);
      relations.push({
        id,
        from,
        to,
        kind: sourcePk.has(column.name) ? "one-to-one" : "many-to-one",
        source: "inferred",
        confidence: exactName ? 0.9 : 0.65,
        notes: exactName
          ? `列名 ${column.name} 与目标表 ${target.displayName} 的主键同名且类型一致`
          : `列名 ${column.name} 推断指向 ${target.displayName}.${targetCol}`,
      });
    }
  }

  relations.sort((a, b) => b.confidence - a.confidence || a.id.localeCompare(b.id));
  return relations.slice(0, MAX_RELATIONS);
}

/**
 * 合并新一轮推断与历史状态：
 * - 用户确认过的关系保持 confirmed（不被降级）
 * - 用户删除过的关系不再回填
 */
export function mergeRelations(
  fresh: Relation[],
  previous: { relations: Relation[]; rejectedRelations: RejectedRelation[] },
): { relations: Relation[]; rejectedRelations: RejectedRelation[] } {
  const rejectedIds = new Set(
    previous.rejectedRelations.map((item) => relationId(item.from, item.to)),
  );
  const previousById = new Map(previous.relations.map((relation) => [relation.id, relation]));

  const merged: Relation[] = [];
  for (const relation of fresh) {
    if (rejectedIds.has(relation.id)) continue;
    const old = previousById.get(relation.id);
    if (old && (old.source === "confirmed" || old.source === "constraint")) {
      merged.push({ ...relation, source: old.source, confidence: old.confidence });
    } else {
      merged.push(relation);
    }
  }

  // 历史里用户确认过但本轮未推断出来的关系：保留（可能是人工补充）
  for (const old of previous.relations) {
    if (old.source !== "confirmed" && old.source !== "constraint") continue;
    if (merged.some((relation) => relation.id === old.id)) continue;
    merged.push(old);
  }

  // 清理已不存在的删除记录（表结构变了，旧记录没有意义）
  const tableNames = new Set(fresh.flatMap((relation) => [relation.from.table, relation.to.table]));
  const rejectedRelations = previous.rejectedRelations.filter((item) =>
    tableNames.has(item.from.table) || tableNames.has(item.to.table));

  return { relations: merged.slice(0, MAX_RELATIONS), rejectedRelations };
}

/** 生成实体清单（主键 + fact/dim 角色） */
export function buildEntities(tables: ExplorationTable[]): RelationEntity[] {
  return tables.map((table) => ({
    table: table.displayName,
    primaryKey: pickPrimaryKey(table.columns),
    role: hasMeasure(table.columns) ? "fact" : "dim",
  }));
}

// ============================================================================
// Mermaid
// ============================================================================

/** 实体 / 列名转 Mermaid 安全标识符 */
function safeIdentifier(name: string, used: Set<string>): string {
  let id = name.replace(/[^A-Za-z0-9_-]/g, "_");
  if (!id) id = "entity";
  if (/^\d/.test(id)) id = `_${id}`;
  let unique = id;
  let index = 2;
  while (used.has(unique)) {
    unique = `${id}_${index}`;
    index += 1;
  }
  used.add(unique);
  return unique;
}

/**
 * 生成 Mermaid erDiagram 文本。
 *
 * 推断关系在标签后追加「推断」字样（Mermaid ER 不支持虚线样式）。
 */
export function buildMermaid(tables: ExplorationTable[], relations: Relation[]): string {
  const used = new Set<string>();
  const idByTable = new Map<string, string>();
  for (const table of tables) {
    idByTable.set(table.displayName, safeIdentifier(table.displayName, used));
  }

  const lines: string[] = ["erDiagram"];

  for (const table of tables) {
    const tableId = idByTable.get(table.displayName)!;
    const columns = [...table.columns]
      .sort((a, b) => {
        const rank = (role: string) => (role === "key" ? 0 : role === "time" ? 1 : role === "measure" ? 2 : 3);
        return rank(a.role) - rank(b.role);
      })
      .slice(0, MAX_COLUMNS_PER_ENTITY);

    const fkColumns = new Set(
      relations.filter((relation) => relation.from.table === table.displayName).map((relation) => relation.from.column),
    );
    const typeNames = new Map<string, string>();
    const columnNames = new Set<string>();

    lines.push(`  ${tableId} {`);
    for (const column of columns) {
      const typeId = (() => {
        if (typeNames.has(column.type)) return typeNames.get(column.type)!;
        const generated = safeIdentifier(column.type.replace(/[(), ]/g, "_"), new Set());
        typeNames.set(column.type, generated);
        return generated;
      })();
      const columnId = safeIdentifier(column.name, columnNames);
      const markers: string[] = [];
      if (column.role === "key") markers.push("PK");
      if (fkColumns.has(column.name)) markers.push("FK");
      lines.push(`    ${typeId} ${columnId}${markers.length > 0 ? ` ${markers.join(", ")}` : ""}`);
    }
    lines.push("  }");
  }

  for (const relation of relations) {
    const fromId = idByTable.get(relation.from.table);
    const toId = idByTable.get(relation.to.table);
    if (!fromId || !toId) continue;
    const left = relation.kind === "one-to-one" ? "||--||" : "||--o{";
    const label = relation.source === "inferred"
      ? `${relation.from.column} 推断`
      : relation.from.column;
    lines.push(`  ${toId} ${left} ${fromId} : "${escapeMermaidLabel(label)}"`);
  }

  return lines.join("\n");
}

function escapeMermaidLabel(value: string): string {
  return value.replace(/"/g, "'");
}

/** 关系来源的展示标签 */
export function sourceLabel(source: RelationSource): string {
  if (source === "constraint") return "约束";
  if (source === "confirmed") return "已确认";
  return "推断";
}
