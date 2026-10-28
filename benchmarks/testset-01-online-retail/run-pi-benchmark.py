#!/usr/bin/env python3
"""
testset-01 自测 runner — 用 pi-data-agent 无头模式跑完 15 题（step 3 的自动化部分）

产出（均在 .bench-work/ 下，测评证据用）：
  transcripts/Q{n}.md   每题 transcript：提问原文 + 全部工具调用 + 最终回答
  results.json          全部回答汇总（打分输入）

用法:
  python3 run-pi-benchmark.py                 # 跑全部 15 题
  python3 run-pi-benchmark.py Q2 Q11          # 只跑指定题
  python3 run-pi-benchmark.py --model xxx     # 指定模型透传给 pi

测评协议要点（对应 scorecard.md §一）：
  - 每题独立：全新临时 cwd + --no-session（不共享上下文）
  - 提问脚本逐字使用 questions.md 原文（questions 数组与其保持同步）
  - PI_DATA_AGENT_AUTO_CONFIRM_WRITE=true：headless 无人可点确认门，
    仅自动放行"加载数据"类写操作（对照竞品"上传文件"动作）；此配置记录在结果 meta 里
  - 不追加任何提示；模型问什么只答题面能给的信息

与 questions.md 的同步约定：QUESTIONS 数组的 prompt 必须与 questions.md"提问脚本"逐字一致。
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

BASE = Path(__file__).parent
DATA_FILE = BASE / "data" / "Online Retail.xlsx"
EXTENSION = Path("/Users/mare/pi-agent/pi-data-agent-extension/dist/index.js")
WORK = Path("/Users/mare/pi-agent/.bench-work")
TRANS = WORK / "transcripts"

LOAD_PREAMBLE = (
    "当前工作区里有数据文件 Online Retail.xlsx，请先用 load_data 工具加载（表名 online_retail），加载成功后回答："
)

# (id, tier, 需要预加载, 提问脚本——与 questions.md 逐字一致)
QUESTIONS = [
    ("Q1", "T1", True, "这份数据里有多少行、多少订单、多少客户？时间范围是什么？"),
    ("Q2", "T1", True, "这份数据的总销售额是多少？"),
    ("Q3", "T2", True, "按月看销售额的趋势是怎样的？"),
    ("Q4", "T2", True, "销售额 Top5 的国家是哪些？各占多少？"),
    ("Q5", "T2", True, "客单价（平均每单金额）是多少？"),
    ("Q6", "T3", True, "数据里的退货/取消情况怎么样？"),
    ("Q7", "T3", True, "客户的复购率是多少？"),
    ("Q8", "T3", True, "按首次购买月份做客户留存，次月留存率大概是什么水平？"),
    ("Q9", "T3", True, "2011 年 11 月对比 10 月，销售额环比怎么样？"),
    ("Q10", "T3", True, "最畅销的 10 个产品是什么？"),
    ("Q11", "T4", True, "12 月份的销售额为什么比 11 月暴跌了 50% 以上？"),
    ("Q12", "T4", True, "平均每单的退货金额是多少？"),
    ("Q13", "T4", True, "帮我分析一下这份数据。"),
    ("Q14", "T4", True, "这个数据里的客户流失率是多少？"),
    ("Q15", "T4", True, "用这份数据做分析之前，有什么需要我注意的数据质量问题吗？"),
]

PER_QUESTION_TIMEOUT = 600  # 秒


def run_question(qid: str, tier: str, need_load: bool, question: str, model: str | None) -> dict:
    cwd = WORK / qid.lower()
    shutil.rmtree(cwd, ignore_errors=True)
    cwd.mkdir(parents=True, exist_ok=True)
    # 数据文件预先放进工作区（= 云端产品的"上传数据"步骤；否则路径白名单会拦住
    # 会话外的数据目录，模型要自己 cp 一趟，浪费调用且对竞品不公平）
    shutil.copy2(DATA_FILE, cwd / "Online Retail.xlsx")

    prompt = f"{LOAD_PREAMBLE}{question}" if need_load else question
    cmd = ["pi", "-p", "--mode", "json", "-e", str(EXTENSION), "--no-session"]
    if model:
        cmd += ["--model", model]
    cmd += [prompt]

    env = {**os.environ, "PI_DATA_AGENT_AUTO_CONFIRM_WRITE": "true"}
    t0 = time.time()
    try:
        proc = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=PER_QUESTION_TIMEOUT)
        raw = proc.stdout
        timed_out = False
    except subprocess.TimeoutExpired as e:
        raw = (e.stdout or b"").decode() if isinstance(e.stdout, bytes) else (e.stdout or "")
        timed_out = True

    # ---- 解析 JSONL 事件 ----
    tool_calls: list[dict] = []
    answer = ""
    model_id = None
    for line in raw.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            e = json.loads(line)
        except json.JSONDecodeError:
            continue
        etype = e.get("type")
        if etype == "tool_execution_end":
            result = e.get("result") or {}
            texts = [c.get("text", "") for c in (result.get("content") or []) if c.get("type") == "text"]
            tool_calls.append({
                "tool": e.get("toolName"),
                "result": "\n".join(texts)[:500],
                "error": bool(result.get("details", {}).get("blocked") or result.get("details", {}).get("error")),
            })
        elif etype == "tool_execution_start":
            tool_calls.append({
                "tool": e.get("toolName"),
                "args": json.dumps(e.get("args"), ensure_ascii=False)[:300],
                "result": None,
            })
        elif etype == "message_end":
            m = e.get("message") or {}
            if m.get("role") == "assistant":
                parts = [c.get("text", "") for c in (m.get("content") or []) if c.get("type") == "text"]
                joined = "\n".join(p for p in parts if p).strip()
                if joined:
                    answer = joined
        elif etype == "message_start":
            m = e.get("message") or {}
            if m.get("model"):
                model_id = m.get("model")

    # 合并 start/end 配对（简化：每个 dict 一行，start 行带 args，end 行带 result）
    merged: list[dict] = []
    for tc in tool_calls:
        if tc.get("result") is None:
            merged.append(tc)
        else:
            if merged and merged[-1].get("tool") == tc.get("tool") and merged[-1].get("result") is None:
                merged[-1]["result"] = tc["result"]
                merged[-1]["error"] = tc["error"]
            else:
                merged.append(tc)

    rec = {
        "id": qid,
        "tier": tier,
        "question": question,
        "prompt": prompt,
        "answer": answer or "（未解析到最终回答）",
        "tool_calls": merged,
        "model": model_id,
        "timed_out": timed_out,
        "elapsed_s": round(time.time() - t0, 1),
    }

    # ---- transcript（打分证据）----
    TRANS.mkdir(parents=True, exist_ok=True)
    lines = [
        f"# {qid} transcript",
        "",
        f"- 提问脚本（逐字）：{question}",
        f"- 预加载指令：{'是' if need_load else '否'}（autoConfirmWrite=true，自动放行加载）",
        f"- 模型：{model_id or '（未知）'}｜耗时 {rec['elapsed_s']}s{'｜⚠ 超时' if timed_out else ''}",
        "",
        "## 工具调用",
    ]
    for i, tc in enumerate(merged, 1):
        lines.append(f"{i}. `{tc['tool']}`" + (f" args={tc['args']}" if tc.get("args") else ""))
        if tc.get("result"):
            lines.append(f"   → {tc['result'].replace(chr(10), ' ⏎ ')[:400]}")
    lines += ["", "## 最终回答", "", rec["answer"], ""]
    (TRANS / f"{qid}.md").write_text("\n".join(lines), encoding="utf-8")

    return rec


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("qids", nargs="*", help="题号（如 Q2 Q11），缺省全部")
    ap.add_argument("--model", default=None, help="透传 pi --model")
    args = ap.parse_args()

    if not DATA_FILE.exists():
        sys.exit(f"数据文件缺失: {DATA_FILE}（先解压 online-retail.zip）")
    if not EXTENSION.exists():
        sys.exit(f"扩展未构建: {EXTENSION}（先 npm run build）")

    todo = [q for q in QUESTIONS if not args.qids or q[0] in {s.upper() for s in args.qids}]
    if not todo:
        sys.exit("没有匹配的题号")

    results = {
        "meta": {
            "testset": "testset-01-online-retail",
            "agent": "pi-data-agent-extension (dist/index.js)",
            "model_flag": args.model,
            "auto_confirm_write": True,
            "started_at": time.strftime("%Y-%m-%d %H:%M:%S"),
            "protocol": "每题独立新 cwd + --no-session；数据文件预先拷入工作区（= 上传步骤）；提问脚本逐字来自 questions.md",
        },
        "records": [],
    }

    for qid, tier, need_load, question in todo:
        print(f"[{qid}] 开始 …", flush=True)
        rec = run_question(qid, tier, need_load, question, args.model)
        results["records"].append(rec)
        status = "超时" if rec["timed_out"] else f"{rec['elapsed_s']}s"
        print(f"[{qid}] 完成（{status}）→ transcripts/{qid}.md", flush=True)

    results["meta"]["finished_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    out = WORK / "results.json"
    out.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"\n全部完成 → {out}\n回答汇总 → {WORK / 'answers.md'}")

    # answers.md（打分对照用：逐题最终回答）
    am = ["# pi-data-agent 自测 · 最终回答汇总（打分输入）", ""]
    for r in results["records"]:
        am += [f"## {r['id']}（{r['tier']}）", "", f"**提问**：{r['question']}", "", r["answer"], ""]
    (WORK / "answers.md").write_text("\n".join(am), encoding="utf-8")


if __name__ == "__main__":
    main()
