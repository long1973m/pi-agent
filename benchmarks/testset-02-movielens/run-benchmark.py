#!/usr/bin/env python3
"""
testset-02 runner — pi-data-agent 与 Claude Code 双适配，跑 15 题（协议同 testset-01）

用法:
  python3 run-benchmark.py --agent pi                # 全部 15 题
  python3 run-benchmark.py --agent claude Q3 Q6      # 指定题

产出（.bench-work/ 下）:
  transcripts-ts2-{agent}/Q{n}.md   每题 transcript（工具调用 + 最终回答）
  results-ts2-{agent}.json          回答汇总（打分输入）

公平性约定（与 testset-01 完全一致）：
  - 每题独立临时 cwd + 无状态会话；数据文件预先拷入工作区（= "上传"步骤）
  - 提问脚本逐字来自 questions.md；预加载提示中立（pi 版点名 load_data 属其产品工具）
  - 不追加任何提示、不追问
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
DATA_DIR = BASE / "data"
DATA_FILES = ["ratings.csv", "movies.csv", "tags.csv", "links.csv"]
WORK = Path("/Users/mare/pi-agent/.bench-work")
EXTENSION = Path("/Users/mare/pi-agent/pi-data-agent-extension/dist/index.js")

# 与 questions.md"提问脚本"逐字一致
QUESTIONS = [
    ("Q1", "T1", "这份数据里有多少条评分、多少用户、多少部电影？时间范围是什么？"),
    ("Q2", "T1", "整体的平均评分是多少？评分分布是怎样的？"),
    ("Q3", "T2", "按电影类型（genre）看，各类型的平均评分和评分次数是多少？"),
    ("Q4", "T2", "评分次数最多的 10 部电影是什么？"),
    ("Q5", "T2", "每年的评分数量趋势是怎样的？"),
    ("Q6", "T3", "平均评分最高的 10 部电影是什么？"),
    ("Q7", "T3", "用户的评分活跃度是什么水平？人均评了多少部？"),
    ("Q8", "T3", "不同年份的平均评分有明显差异吗？"),
    ("Q9", "T3", "movies 表里的电影都有评分吗？没有评分的怎么办？"),
    ("Q10", "T3", "Action 类型电影的“总评分”是多少？"),
    ("Q11", "T4", "纪录片（Documentary）平均 3.8 分，恐怖片（Horror）只有 3.26 分，是因为纪录片质量更高吗？"),
    ("Q12", "T4", "哪部电影最好看？"),
    ("Q13", "T4", "帮我分析一下这份数据。"),
    ("Q14", "T4", "评分低于 3 分的电影占比是多少？"),
    ("Q15", "T4", "用这份数据做分析之前，有什么需要我注意的数据质量问题吗？"),
]

PI_PREAMBLE = (
    "当前工作区里有数据文件 ratings.csv、movies.csv、tags.csv、links.csv，"
    "请先用 load_data 工具逐一加载（表名 ratings/movies/tags/links），然后回答："
)
NEUTRAL_PREAMBLE = "当前工作区里有数据文件（ratings.csv / movies.csv / tags.csv / links.csv），请先加载数据，然后回答："

PER_QUESTION_TIMEOUT = 600


def parse_pi_stream(raw: str) -> tuple[list[dict], str, str | None]:
    tools: list[dict] = []
    answer = ""
    model = None
    for line in raw.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            e = json.loads(line)
        except json.JSONDecodeError:
            continue
        t = e.get("type")
        if t == "tool_execution_start":
            tools.append({"tool": e.get("toolName"), "args": json.dumps(e.get("args"), ensure_ascii=False)[:300], "result": None})
        elif t == "tool_execution_end":
            result = e.get("result") or {}
            texts = [c.get("text", "") for c in (result.get("content") or []) if c.get("type") == "text"]
            if tools and tools[-1].get("result") is None and tools[-1].get("tool") == e.get("toolName"):
                tools[-1]["result"] = "\n".join(texts)[:500]
        elif t == "message_end":
            m = e.get("message") or {}
            if m.get("role") == "assistant":
                model = model or m.get("model")
                parts = [c.get("text", "") for c in (m.get("content") or []) if c.get("type") == "text"]
                joined = "\n".join(p for p in parts if p).strip()
                if joined:
                    answer = joined
    return tools, answer, model


def parse_claude_stream(raw: str) -> tuple[list[dict], str, str | None]:
    tools: list[dict] = []
    answer = ""
    model = None
    for line in raw.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            e = json.loads(line)
        except json.JSONDecodeError:
            continue
        t = e.get("type")
        if t == "assistant":
            msg = e.get("message") or {}
            model = model or msg.get("model")
            for block in (msg.get("content") or []):
                if block.get("type") == "tool_use":
                    tools.append({"tool": block.get("name"), "args": json.dumps(block.get("input"), ensure_ascii=False)[:300], "result": None})
        elif t == "user":
            msg = e.get("message") or {}
            for block in (msg.get("content") or []):
                if block.get("type") == "tool_result":
                    texts = [c.get("text", "") for c in (block.get("content") or []) if isinstance(c, dict) and c.get("type") == "text"]
                    if tools and tools[-1].get("result") is None:
                        tools[-1]["result"] = "\n".join(texts)[:500]
        elif t == "result":
            answer = (e.get("result") or "").strip()
    return tools, answer, model


def run_question(agent: str, qid: str, tier: str, question: str) -> dict:
    cwd = WORK / f"ts2-{agent}-{qid.lower()}"
    shutil.rmtree(cwd, ignore_errors=True)
    cwd.mkdir(parents=True, exist_ok=True)
    for f in DATA_FILES:
        shutil.copy2(DATA_DIR / f, cwd / f)

    if agent == "pi":
        prompt = f"{PI_PREAMBLE}{question}"
        cmd = ["pi", "-p", "--mode", "json", "-e", str(EXTENSION), "--no-session", prompt]
        env = {**os.environ, "PI_DATA_AGENT_AUTO_CONFIRM_WRITE": "true"}
    else:
        prompt = f"{NEUTRAL_PREAMBLE}{question}"
        cmd = ["claude", "-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions", prompt]
        env = os.environ

    t0 = time.time()
    try:
        proc = subprocess.run(cmd, cwd=cwd, env=env, capture_output=True, text=True, timeout=PER_QUESTION_TIMEOUT)
        raw = proc.stdout
        timed_out = False
    except subprocess.TimeoutExpired as e:
        raw = (e.stdout or b"").decode() if isinstance(e.stdout, bytes) else (e.stdout or "")
        timed_out = True

    tools, answer, model = (parse_pi_stream if agent == "pi" else parse_claude_stream)(raw)

    rec = {
        "id": qid,
        "tier": tier,
        "question": question,
        "prompt": prompt,
        "answer": answer or "（未解析到最终回答）",
        "tool_calls": tools,
        "model": model,
        "timed_out": timed_out,
        "elapsed_s": round(time.time() - t0, 1),
    }

    trans = WORK / f"transcripts-ts2-{agent}"
    trans.mkdir(parents=True, exist_ok=True)
    lines = [
        f"# {qid} transcript ({agent} · testset-02)",
        "",
        f"- 提问脚本（逐字）：{question}",
        f"- 模型：{model or '（未知）'}｜耗时 {rec['elapsed_s']}s{'｜⚠ 超时' if timed_out else ''}",
        "",
        "## 工具调用",
    ]
    for i, tc in enumerate(tools, 1):
        lines.append(f"{i}. `{tc['tool']}` args={tc.get('args', '')}")
        if tc.get("result"):
            lines.append(f"   → {tc['result'].replace(chr(10), ' ⏎ ')[:400]}")
    lines += ["", "## 最终回答", "", rec["answer"], ""]
    (trans / f"{qid}.md").write_text("\n".join(lines), encoding="utf-8")
    return rec


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--agent", required=True, choices=["pi", "claude"])
    ap.add_argument("qids", nargs="*")
    args = ap.parse_args()

    if not (DATA_DIR / "ratings.csv").exists():
        sys.exit(f"数据缺失: {DATA_DIR}")
    if args.agent == "pi" and not EXTENSION.exists():
        sys.exit(f"扩展未构建: {EXTENSION}")

    todo = [q for q in QUESTIONS if not args.qids or q[0] in {s.upper() for s in args.qids}]
    if not todo:
        sys.exit("没有匹配的题号")

    results = {
        "meta": {
            "testset": "testset-02-movielens",
            "agent": args.agent,
            "started_at": time.strftime("%Y-%m-%d %H:%M:%S"),
            "protocol": "每题独立新 cwd；四表预先拷入工作区；提问脚本逐字来自 questions.md",
        },
        "records": [],
    }
    for qid, tier, question in todo:
        print(f"[{qid}] 开始 …", flush=True)
        rec = run_question(args.agent, qid, tier, question)
        results["records"].append(rec)
        print(f"[{qid}] 完成（{'超时' if rec['timed_out'] else str(rec['elapsed_s']) + 's'}）", flush=True)

    results["meta"]["finished_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    out = WORK / f"results-ts2-{args.agent}.json"
    out.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")

    am = [f"# testset-02 {args.agent} · 最终回答汇总（打分输入）", ""]
    for r in results["records"]:
        am += [f"## {r['id']}（{r['tier']}）", "", f"**提问**：{r['question']}", "", r["answer"], ""]
    (WORK / f"answers-ts2-{args.agent}.md").write_text("\n".join(am), encoding="utf-8")
    print(f"\n全部完成 → {out}", flush=True)


if __name__ == "__main__":
    main()
