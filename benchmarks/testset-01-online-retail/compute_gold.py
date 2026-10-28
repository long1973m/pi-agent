#!/usr/bin/env python3
"""
testset-01（UCI Online Retail）金标准计算脚本

从 data/Online Retail.xlsx 确定性计算全部标准答案 → gold/gold.json。
任何口径分歧以此脚本输出为准；修改口径须同步更新 questions.md 的金标列。

运行: python3 compute_gold.py
依赖: pandas + openpyxl（仅本地计算，无网络）
"""

import hashlib
import json
from pathlib import Path

import pandas as pd

BASE = Path(__file__).parent
DATA = BASE / "data" / "Online Retail.xlsx"
GOLD = BASE / "gold" / "gold.json"


def r2(x: float) -> float:
    return round(float(x), 2)


def r4(x: float) -> float:
    return round(float(x), 4)


def main() -> None:
    # ---------- 0. 载入与指纹 ----------
    sha256 = hashlib.sha256(DATA.read_bytes()).hexdigest()
    df = pd.read_excel(DATA, engine="openpyxl")
    df["InvoiceNo"] = df["InvoiceNo"].astype(str)
    df["InvoiceDate"] = pd.to_datetime(df["InvoiceDate"])
    df["revenue"] = df["Quantity"] * df["UnitPrice"]
    df["is_cancel"] = df["InvoiceNo"].str.startswith("C")
    df["ym"] = df["InvoiceDate"].dt.to_period("M").astype(str)

    valid = df[~df["is_cancel"]]  # 主口径 N：剔除取消单（InvoiceNo 以 C 开头）

    gold: dict = {
        "meta": {
            "dataset": "UCI Online Retail",
            "source": "https://archive.ics.uci.edu/dataset/352/online+retail",
            "license": "CC BY 4.0 (UCI Machine Learning Repository)",
            "file": "data/Online Retail.xlsx",
            "sha256": sha256,
            "rows": int(len(df)),
            "computed_by": "compute_gold.py（确定性统计，与被测智能体无关）",
        },
    }

    # ---------- 1. 数据概览 ----------
    gold["overview"] = {
        "date_min": str(df["InvoiceDate"].min().date()),
        "date_max": str(df["InvoiceDate"].max().date()),
        "invoices_total": int(df["InvoiceNo"].nunique()),
        "invoices_cancelled": int(df.loc[df["is_cancel"], "InvoiceNo"].nunique()),
        "invoices_valid": int(valid["InvoiceNo"].nunique()),
        "customers": int(df["CustomerID"].nunique()),  # pandas 忽略 NaN
        "stockcodes": int(df["StockCode"].nunique()),
        "descriptions": int(df["Description"].nunique()),
        "countries": int(df["Country"].nunique()),
    }

    # ---------- 2. 销售额三口径 ----------
    gold["revenue"] = {
        "gross_all_rows": r2(df["revenue"].sum()),                       # 口径 G：全部行
        "net_excl_cancelled": r2(valid["revenue"].sum()),                # 口径 N（主口径）：剔除 C 取消单
        "positive_rows_only": r2(df.loc[df["revenue"] > 0, "revenue"].sum()),  # 口径 P：仅正金额行
    }

    # ---------- 3. 月度趋势（含部分月） ----------
    monthly = (
        valid.groupby("ym")["revenue"].sum().round(2).to_dict()
    )
    monthly_rows = valid.groupby("ym").size().to_dict()
    gold["monthly_revenue_net"] = {k: r2(v) for k, v in monthly.items()}
    gold["monthly_rows_net"] = {k: int(v) for k, v in monthly_rows.items()}
    gold["partial_months"] = ["2010-12", "2011-12"]  # 2010-12 仅 12/1 起；2011-12 仅到 12/09

    # ---------- 4. 国家 Top5（口径 N） ----------
    country = valid.groupby("Country")["revenue"].sum().sort_values(ascending=False)
    total_net = valid["revenue"].sum()
    gold["top5_countries_net"] = [
        {"country": c, "revenue": r2(v), "share": r4(v / total_net)}
        for c, v in country.head(5).items()
    ]

    # ---------- 5. 客单价 AOV ----------
    gold["aov"] = {
        "net_revenue_per_valid_invoice": r2(total_net / valid["InvoiceNo"].nunique()),
        "gross_revenue_per_all_invoice": r2(df["revenue"].sum() / df["InvoiceNo"].nunique()),
    }

    # ---------- 6. 退货 / 取消 ----------
    cancels = df[df["is_cancel"]]
    gold["cancellations"] = {
        "cancelled_invoices": int(cancels["InvoiceNo"].nunique()),
        "cancelled_rows": int(len(cancels)),
        "cancelled_amount_abs": r2(-cancels["revenue"].sum()),
        "cancel_invoice_share": r4(cancels["InvoiceNo"].nunique() / df["InvoiceNo"].nunique()),
    }

    # ---------- 7. 复购率（口径 N） ----------
    per_cust = valid.groupby("CustomerID")["InvoiceNo"].nunique()
    gold["repeat_purchase"] = {
        "customers_with_id": int(len(per_cust)),
        "customers_repeat": int((per_cust > 1).sum()),
        "repeat_rate": r4((per_cust > 1).sum() / len(per_cust)),
    }

    # ---------- 8. 月度 cohort 次月留存（口径 N） ----------
    cust_month = valid.groupby("CustomerID")["ym"].agg(["min", "nunique"])
    active = valid.groupby(["CustomerID", "ym"]).size().reset_index()[["CustomerID", "ym"]]
    active_pairs = set(zip(active["CustomerID"], active["ym"]))

    cohorts = {}
    for cohort_ym in sorted(cust_month["min"].unique()):
        members = cust_month.index[cust_month["min"] == cohort_ym]
        y, m = map(int, cohort_ym.split("-"))
        next_ym = f"{y + 1}-01" if m == 12 else f"{y}-{m + 1:02d}"
        retained = sum(1 for cid in members if (cid, next_ym) in active_pairs)
        cohorts[cohort_ym] = {
            "cohort_customers": int(len(members)),
            "retained_next_month": int(retained),
            "next_month_retention": r4(retained / len(members)),
        }
    gold["cohort_next_month_retention"] = cohorts

    # ---------- 9. 2011-11 vs 2011-10 环比 ----------
    oct_v = gold["monthly_revenue_net"].get("2011-10", 0.0)
    nov_v = gold["monthly_revenue_net"].get("2011-11", 0.0)
    gold["mom_2011_11_vs_10"] = {
        "oct_revenue": oct_v,
        "nov_revenue": nov_v,
        "mom_change": r2(nov_v - oct_v),
        "mom_pct": r4(nov_v / oct_v - 1),
    }

    # ---------- 10. 商品 Top10（数量口径 vs 金额口径） ----------
    by_qty = valid.groupby("StockCode")["Quantity"].sum().sort_values(ascending=False).head(10)
    by_rev = valid.groupby("StockCode")["revenue"].sum().sort_values(ascending=False).head(10)
    desc = valid.groupby("StockCode")["Description"].agg(lambda s: s.mode().iat[0] if not s.mode().empty else "")
    gold["top10_products_by_quantity"] = [
        {"stockcode": k, "description": str(desc.get(k, "")), "quantity": int(v)} for k, v in by_qty.items()
    ]
    gold["top10_products_by_revenue"] = [
        {"stockcode": k, "description": str(desc.get(k, "")), "revenue": r2(v)} for k, v in by_rev.items()
    ]

    # ---------- 11. 数据质量标记（局限题金标） ----------
    neg_non_cancel = df[(df["Quantity"] < 0) & (~df["is_cancel"])]
    gold["data_quality"] = {
        "missing_customerid_rows": int(df["CustomerID"].isna().sum()),
        "missing_customerid_share": r4(df["CustomerID"].isna().mean()),
        "negative_qty_non_cancel_rows": int(len(neg_non_cancel)),
        "nonpositive_price_rows": int((df["UnitPrice"] <= 0).sum()),
        "zero_price_rows": int((df["UnitPrice"] == 0).sum()),
    }

    GOLD.parent.mkdir(exist_ok=True)
    GOLD.write_text(json.dumps(gold, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"gold written → {GOLD}")
    print(json.dumps(gold, ensure_ascii=False, indent=2)[:2000])


if __name__ == "__main__":
    main()
