/**
 * v0.34 MP-6 — 地图的确定性 Markdown
 *
 * 一句话：把一张地图拼成一段人能读、机器能逐字比对的文本。
 *
 * 三条约束：
 * 1. **纯模板拼装**：不调 LLM、不读时间当前值；同样的地图数据每次输出完全一致。
 * 2. **字段缺失就整行省略**：不用「—」「未知」之类占位符凑数。
 * 3. **拓扑序**：父在前子在后，同层按 pinnedAt 升序；检测到环则回退为
 *    全部按 pinnedAt 排序并在文首标注——宁可不完美，也不能不出。
 */

import type { AnalysisMap, MapNode } from "./types.js";

const CALIBER_KIND_LABELS: Record<string, string> = {
  user: "用户指定",
  verified: "已验证",
  default: "默认",
  dictionary: "字典",
  model: "模型",
};

const EDGE_KIND_LABELS: Record<string, string> = {
  derived: "派生",
  compares: "对比",
  related: "相关",
  cross: "交叉",
};

const CHECK_STATUS_LABELS: Record<string, string> = {
  pass: "通过",
  warn: "警告",
  fail: "未通过",
};

/** 压成一行、限制长度（Markdown 标题与列表项不允许换行） */
function oneLine(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * 拓扑排序（Kahn）：返回节点 id 顺序。
 *
 * 同层按 pinnedAt 升序，再按 id 兜底（保证确定性）。
 * 检测到环（或边指向不存在的节点）时返回 null，由调用方回退。
 */
function topologicalOrder(map: AnalysisMap): MapNode[] | null {
  const nodes = map.nodes;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const indegree = new Map<string, number>(nodes.map((node) => [node.id, 0]));
  const outgoing = new Map<string, string[]>(nodes.map((node) => [node.id, []]));

  for (const edge of map.edges) {
    if (!byId.has(edge.from) || !byId.has(edge.to)) return null;
    outgoing.get(edge.from)!.push(edge.to);
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  }

  const compare = (a: MapNode, b: MapNode): number =>
    a.pinnedAt === b.pinnedAt ? (a.id < b.id ? -1 : 1) : a.pinnedAt < b.pinnedAt ? -1 : 1;

  // 简单优先队列：200 个节点，线性取最小足够快，也免去比较器细节
  const ready: MapNode[] = nodes.filter((node) => (indegree.get(node.id) ?? 0) === 0).sort(compare);
  const order: MapNode[] = [];

  while (ready.length > 0) {
    const next = ready.shift()!;
    order.push(next);
    for (const childId of outgoing.get(next.id) ?? []) {
      const remaining = (indegree.get(childId) ?? 0) - 1;
      indegree.set(childId, remaining);
      if (remaining === 0) {
        const child = byId.get(childId)!;
        ready.push(child);
        ready.sort(compare);
      }
    }
  }

  if (order.length !== nodes.length) return null;
  return order;
}

function byPinnedAt(nodes: MapNode[]): MapNode[] {
  return [...nodes].sort((a, b) =>
    a.pinnedAt === b.pinnedAt ? (a.id < b.id ? -1 : 1) : a.pinnedAt < b.pinnedAt ? -1 : 1,
  );
}

/**
 * 渲染整张地图。**同一份数据多次调用输出逐字相同**（`updatedAt` 只取日期）。
 */
export function renderMapMarkdown(map: AnalysisMap): string {
  const lines: string[] = [];
  const date = map.updatedAt.slice(0, 10);

  // 标题必须过 oneLine：store 的 readText 只 trim 首尾，内部换行会原样留下。
  // 不过就会让标题里带「\n## xxx」在导出物里伪造标题层级（MP-7 发现的缺陷）。
  lines.push(`# ${oneLine(map.title, 200)}`);
  lines.push("");
  lines.push(`> 分析地图 · ${map.nodes.length} 个节点 · ${map.edges.length} 条关系 · 更新于 ${date}`);
  lines.push("");

  if (map.nodes.length === 0) {
    lines.push("_（还没有节点。把答案卡钉到地图上，这里就会按顺序列出每一步。）_");
    lines.push("");
    return lines.join("\n");
  }

  const topo = topologicalOrder(map);
  const ordered = topo ?? byPinnedAt(map.nodes);
  if (!topo) {
    lines.push("> ⚠️ 地图中检测到环，已回退为按钉入时间排序。请检查关系方向。");
    lines.push("");
  }

  // 入边索引：给「来源节点」一行用
  const incoming = new Map<string, Array<{ fromId: string; kind: string; basis?: string }>>();
  for (const edge of map.edges) {
    const list = incoming.get(edge.to) ?? [];
    list.push({ fromId: edge.from, kind: edge.kind, basis: edge.basis ?? edge.label });
    incoming.set(edge.to, list);
  }
  const titleOf = new Map(map.nodes.map((node) => [node.id, node.title]));

  ordered.forEach((node, index) => {
    // 同上：节点标题也过 oneLine，否则标题里的换行会顶出一个新的「## 」
    lines.push(`## ${index + 1}. ${oneLine(node.title, 200)}`);
    lines.push("");

    if (node.question) {
      lines.push(oneLine(node.question, 300));
      lines.push("");
    }

    if (node.card?.headline) {
      const h = node.card.headline;
      const value = h.value === null || h.value === undefined ? "" : String(h.value);
      const unit = h.unit ? ` ${h.unit}` : "";
      const conclusion = value ? `${h.label} = ${value}${unit}` : h.label;
      lines.push(`- 结论：${oneLine(conclusion)}`);
    }
    if (node.card?.caliber?.name) {
      const caliber = node.card.caliber;
      const kindLabel = CALIBER_KIND_LABELS[caliber.kind] ?? caliber.kind;
      const granularity = caliber.granularity ? `，${caliber.granularity}` : "";
      lines.push(`- 口径：${oneLine(caliber.name)}（${kindLabel}${granularity}）`);
    }
    // 起止与数据截止三者任一存在就输出：只有 dataCutoff、没有起止的卡片
    // （partial_period 检查推导出来的情况）不能整行丢掉。
    const cardWindow = node.card?.window;
    if (cardWindow?.start || cardWindow?.end || cardWindow?.dataCutoff) {
      const cutoff = cardWindow.dataCutoff ? `（数据截止 ${cardWindow.dataCutoff}）` : "";
      if (cardWindow.start || cardWindow.end) {
        lines.push(`- 时间窗：${cardWindow.start ?? "?"}~${cardWindow.end ?? "?"}${cutoff}`);
      } else {
        // 只有数据截止：不编造起止，直接写截止日
        lines.push(`- 时间窗：数据截止 ${cardWindow.dataCutoff}`);
      }
    }
    if (typeof node.card?.rowCount === "number") {
      const unit = node.card.sample?.unit ?? "行";
      lines.push(`- 样本：${node.card.rowCount} ${unit}`);
    }
    if (node.card?.dataSources && node.card.dataSources.length > 0) {
      const labels = node.card.dataSources
        .map((source) => (source.label ? `${source.kind}(${source.label})` : source.kind))
        .join("、");
      lines.push(`- 数据源：${oneLine(labels)}`);
    }
    for (const edge of incoming.get(node.id) ?? []) {
      const fromTitle = titleOf.get(edge.fromId) ?? edge.fromId;
      const kindLabel = EDGE_KIND_LABELS[edge.kind] ?? edge.kind;
      const basis = edge.basis ? `：${oneLine(edge.basis, 80)}` : "";
      lines.push(`- 来源节点：${oneLine(fromTitle, 80)}（${kindLabel}${basis}）`);
    }
    lines.push("");

    const warnings: string[] = [];
    for (const check of node.card?.checks ?? []) {
      if (check.status === "pass") continue;
      const statusLabel = CHECK_STATUS_LABELS[check.status] ?? check.status;
      warnings.push(`[${statusLabel}] ${oneLine(check.message)}`);
    }
    for (const caveat of node.card?.caveats ?? []) {
      warnings.push(oneLine(caveat));
    }
    if (warnings.length > 0) {
      lines.push("**需要留意**");
      lines.push("");
      for (const warning of warnings) lines.push(`- ${warning}`);
      lines.push("");
    }

    if (node.card?.sql) {
      lines.push("<details><summary>SQL</summary>");
      lines.push("");
      lines.push("```sql");
      lines.push(node.card.sql.trim());
      lines.push("```");
      lines.push("");
      lines.push("</details>");
      lines.push("");
    }

    if (node.note) {
      lines.push(`> ${oneLine(node.note, 400)}`);
      lines.push("");
    }
  });

  return lines.join("\n");
}
