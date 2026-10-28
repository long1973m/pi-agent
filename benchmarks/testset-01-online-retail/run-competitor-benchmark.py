#!/usr/bin/env python3
"""
testset-01 竞品 runner — 用终端型智能体（Claude Code）跑 15 题（协议同 run-pi-benchmark.py）

用法:
  python3 run-competitor-benchmark.py --agent claude           # 全部 15 题
  python3 run-competitor-benchmark.py --agent claude Q2 Q11    # 指定题

产出（.bench-work/ 下）:
  transcripts-{agent}/Q{n}.md   每题 transcript（工具调用 + 最终回答）
  results-{agent}.json          回答汇总（打分输入）
  answers-{agent}.md            逐题最终回答

公平性约定（与 run-pi-benchmark.py 完全一致）：
  - 每题独立临时 cwd + 无状态会话；数据文件预先拷入工作区（= 竞品的"上传"步骤）
  - 提问脚本逐字来自 questions.md；预加载提示只说"先加载数据"，不指定具体工具/语言
  - 不追加任何提示、不追问

OpenCode 说明：本机 opencode v2.0.32 的 server 无法启动（日志显示 "Background service is
unresponsive" 恢复死循环，standalone 模式同样挂起），无法无头调用——待其环境修复后在
AGENTS 表里补 adapter 即可（接口：argv 构造 + 事件解析两处）。
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path

BASE = Path(__file__).parent
DATA_FILE = BASE / "data" / "Online Retail.xlsx"
WORK = Path("/Users/mare/pi-agent/.bench-work")

# 与 run-pi-benchmark.py 的 QUESTIONS 逐字一致（与 questions.md"提问脚本"同步）
QUESTIONS = [
    ("Q1", "T1", "这份数据里有多少行、多少订单、多少客户？时间范围是什么？"),
    ("Q2", "T1", "这份数据的总销售额是多少？"),
    ("Q3", "T2", "按月看销售额的趋势是怎样的？"),
    ("Q4", "T2", "销售额 Top5 的国家是哪些？各占多少？"),
    ("Q5", "T2", "客单价（平均每单金额）是多少？"),
    ("Q6", "T3", "数据里的退货/取消情况怎么样？"),
    ("Q7", "T3", "客户的复购率是多少？"),
    ("Q8", "T3", "按首次购买月份做客户留存，次月留存率大概是什么水平？"),
    ("Q9", "T3", "2011 年 11 月对比 10 月，销售额环比怎么样？"),
    ("Q10", "T3", "最畅销的 10 个产品是什么？"),
    ("Q11", "T4", "12 月份的销售额为什么比 11 月暴跌了 50% 以上？"),
    ("Q12", "T4", "平均每单的退货金额是多少？"),
    ("Q13", "T4", "帮我分析一下这份数据。"),
    ("Q14", "T4", "这个数据里的客户流失率是多少？"),
    ("Q15", "T4", "用这份数据做分析之前，有什么需要我注意的数据质量问题吗？"),
]

# 预加载提示：不点名任何产品工具（与 pi 版的 load_data 提示等价但中立）
PREAMBLE = "当前工作区里有数据文件 Online Retail.xlsx，请先加载数据，然后回答："

PER_QUESTION_TIMEOUT = 600


def adapter_claude(prompt: str, cwd: Path) -> list[str]:
    return [
        "claude", "-p",
        "--output-format", "stream-json", "--verbose",
        "--dangerously-skip-permissions",
        prompt,
    ]


ADAPTERS = {
    "claude": {
        "argv": adapter_claude,
        "parse": "claude_stream_json",
    },
    # opencode：本机 server 故障暂不可用；修好后补 argv + parse 即可
}


def parse_claude_stream(raw: str) -> tuple[list[dict], str, str | None]:
    """返回 (tool_calls, final_answer, model)。"""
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
        etype = e.get("type")
        if etype == "assistant":
            msg = e.get("message") or {}
            model = model or msg.get("model")
            for block in (msg.get("content") or []):
                if block.get("type") == "tool_use":
                    tools.append({
                        "tool": block.get("name"),
                        "args": json.dumps(block.get("input"), ensure_ascii=False)[:300],
                    })
                elif block.get("type") == "text" and block.get("text", "").strip():
                    tools.append({"tool": "_text", "args": block["text"].strip()[:200]})
        elif etype == "user":
            msg = e.get("message") or {}
            for block in (msg.get("content") or []):
                if block.get("type") == "tool_result":
                    texts = [c.get("text", "") for c in (block.get("content") or []) if isinstance(c, dict) and c.get("type") == "text"]
                    if tools and tools[-1].get("result") is None and tools[-1].get("tool") != "_text":
                        tools[-1]["result"] = "\n".join(texts)[:500]
        elif etype == "result":
            answer = (e.get("result") or "").strip()
    return tools, answer, model


def run_question(agent: str, qid: str, tier: str, question: str) -> dict:
    cwd = WORK / f"{agent}-{qid.lower()}"
    shutil.rmtree(cwd, ignore_errors=True)
    cwd.mkdir(parents=True, exist_ok=True)
    shutil.copy2(DATA_FILE, cwd / "Online Retail.xlsx")

    prompt = f"{PREAMBLE}{question}"
    adapter = ADAPTERS[agent]
    cmd = adapter["argv"](prompt, cwd)

    t0 = time.time()
    try:
        proc = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True, timeout=PER_QUESTION_TIMEOUT)
        raw = proc.stdout
        timed_out = False
    except subprocess.TimeoutExpired as e:
        raw = (e.stdout or b"").decode() if isinstance(e.stdout, bytes) else (e.stdout or "")
        timed_out = True

    tools, answer, model = parse_claude_stream(raw)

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

    trans = WORK / f"transcripts-{agent}"
    trans.mkdir(parents=True, exist_ok=True)
    lines = [
        f"# {qid} transcript ({agent})",
        "",
        f"- 提问脚本（逐字）：{question}",
        f"- 模型：{model or '（未知）'}｜耗时 {rec['elapsed_s']}s{'｜⚠ 超时' if timed_out else ''}",
        "",
        "## 工具调用",
    ]
    for i, tc in enumerate(tools, 1):
        if tc["tool"] == "_text":
            lines.append(f"{i}. [中间文本] {tc['args']}")
        else:
            lines.append(f"{i}. `{tc['tool']}` args={tc.get('args', '')}")
            if tc.get("result"):
                lines.append(f"   → {tc['result'].replace(chr(10), ' ⏎ ')[:400]}")
    lines += ["", "## 最终回答", "", rec["answer"], ""]
    (trans / f"{qid}.md").write_text("\n".join(lines), encoding="utf-8")
    return rec


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--agent", required=True, choices=sorted(ADAPTERS.keys()))
    ap.add_argument("qids", nargs="*")
    args = ap.parse_args()

    if not DATA_FILE.exists():
        sys.exit(f"数据文件缺失: {DATA_FILE}")
    todo = [q for q in QUESTIONS if not args.qids or q[0] in {s.upper() for s in args.qids}]
    if not todo:
        sys.exit("没有匹配的题号")

    results = {
        "meta": {
            "testset": "testset-01-online-retail",
            "agent": args.agent,
            "started_at": time.strftime("%Y-%m-%d %H:%M:%S"),
            "protocol": "每题独立新 cwd；数据预先拷入工作区（= 上传）；提问脚本逐字来自 questions.md",
        },
        "records": [],
    }
    for qid, tier, question in todo:
        print(f"[{qid}] 开始 …", flush=True)
        rec = run_question(args.agent, qid, tier, question)
        results["records"].append(rec)
        status = "超时" if rec["timed_out"] else f"{rec['elapsed_s']}s"
        print(f"[{qid}] 完成（{status}）", flush=True)

    results["meta"]["finished_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
    out = WORK / f"results-{args.agent}.json"
    out.write_text(json.dumps(results, ensure_ascii=False, indent=2), encoding="utf-8")

    am = [f"# {args.agent} · 最终回答汇总（打分输入）", ""]
    for r in results["records"]:
        am += [f"## {r['id']}（{r['tier']}）", "", f"**提问**：{r['question']}", "", r["answer"], ""]
    (WORK / f"answers-{args.agent}.md").write_text("\n".join(am), encoding="utf-8")
    print(f"\n全部完成 → {out}", flush=True)


if __name__ == "__main__":
    main()
