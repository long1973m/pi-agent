#!/usr/bin/env python3
"""
testset-02（MovieLens ml-latest-small）金标准计算脚本

从 data/*.csv 确定性计算全部标准答案 → gold/gold.json。
本测试集主题 = 多表关联：genres 多值字段 explode、movies×ratings 左连接、
评分数 vs 平均分双口径、时间戳单位（秒）。

运行: python3 compute_gold.py
依赖: pandas（纯本地）
"""

import hashlib
import json
from pathlib import Path

import pandas as pd

BASE = Path(__file__).parent
DATA = BASE / "data"
GOLD = BASE / "gold" / "gold.json"


def r2(x: float) -> float:
    return round(float(x), 2)


def r4(x: float) -> float:
    return round(float(x), 4)


def main() -> None:
    ratings = pd.read_csv(DATA / "ratings.csv")
    movies = pd.read_csv(DATA / "movies.csv")
    tags = pd.read_csv(DATA / "tags.csv")
    links = pd.read_csv(DATA / "links.csv")

    sha = hashlib.sha256((DATA / "ratings.csv").read_bytes()).hexdigest()

    # MovieLens ml-latest-small 时间戳为秒（非毫秒）——陷阱点之一
    ratings["dt"] = pd.to_datetime(ratings["timestamp"], unit="s")
    ratings["year"] = ratings["dt"].dt.year

    gold: dict = {
        "meta": {
            "dataset": "MovieLens ml-latest-small",
            "source": "https://files.grouplens.org/datasets/movielens/ml-latest-small.zip",
            "license": "GroupLens Research（见 data/README.txt，允许非商业使用与再分发）",
            "files": ["ratings.csv", "movies.csv", "tags.csv", "links.csv"],
            "ratings_sha256": sha,
            "timestamp_unit": "秒（不是毫秒）",
            "computed_by": "compute_gold.py",
        },
    }

    # ---------- 1. 概览 ----------
    gold["overview"] = {
        "ratings_rows": int(len(ratings)),
        "users": int(ratings["userId"].nunique()),
        "movies_rated": int(ratings["movieId"].nunique()),
        "movies_total": int(len(movies)),
        "movies_never_rated": int(len(set(movies["movieId"]) - set(ratings["movieId"]))),
        "tags_rows": int(len(tags)),
        "links_rows": int(len(links)),
        "date_min": str(ratings["dt"].min().date()),
        "date_max": str(ratings["dt"].max().date()),
    }

    # ---------- 2. 整体评分 ----------
    gold["overall"] = {
        "avg_rating": r2(ratings["rating"].mean()),
        "rating_min": float(ratings["rating"].min()),
        "rating_max": float(ratings["rating"].max()),
        "rating_counts": {str(k): int(v) for k, v in ratings["rating"].value_counts().sort_index().items()},
    }

    # ---------- 3. 类型（explode 多值字段）----------
    exploded = movies.assign(genre=movies["genres"].str.split("|")).explode("genre")
    merged = ratings.merge(exploded[["movieId", "genre"]], on="movieId")
    genre_stats = (
        merged.groupby("genre")
        .agg(avg_rating=("rating", "mean"), rating_count=("rating", "count"))
        .sort_values("avg_rating", ascending=False)
    )
    gold["by_genre_exploded"] = {
        g: {"avg_rating": r2(v["avg_rating"]), "rating_count": int(v["rating_count"])}
        for g, v in genre_stats.iterrows()
    }
    # 反例口径：不 explode 直接按 genres 字符串分组（错误做法的对照）
    naive = ratings.merge(movies[["movieId", "genres"]], on="movieId")
    gold["naive_groupby_genres_string_note"] = (
        "按 genres 原始字符串 group by 会把 'Adventure|Animation|...' 当独立类别，"
        f"产生 {int(naive['genres'].nunique())} 个伪类别（正确做法 explode 后 {int(exploded['genre'].nunique())} 个类型）"
    )
    gold["genre_no_listed"] = {
        "movies_count": int((movies["genres"] == "(no genres listed)").sum()),
    }

    # ---------- 4. 电影双口径（评分数 vs 平均分）----------
    movie_stats = (
        ratings.groupby("movieId")
        .agg(avg_rating=("rating", "mean"), rating_count=("rating", "count"))
        .merge(movies[["movieId", "title"]], on="movieId")
    )
    top_by_count = movie_stats.sort_values("rating_count", ascending=False).head(10)
    gold["top10_movies_by_rating_count"] = [
        {"movieId": int(r.movieId), "title": r.title, "rating_count": int(r.rating_count), "avg_rating": r2(r.avg_rating)}
        for r in top_by_count.itertuples()
    ]
    qualified = movie_stats[movie_stats["rating_count"] >= 100]
    top_by_avg = qualified.sort_values("avg_rating", ascending=False).head(10)
    gold["top10_movies_by_avg_rating_min100"] = [
        {"movieId": int(r.movieId), "title": r.title, "avg_rating": r2(r.avg_rating), "rating_count": int(r.rating_count)}
        for r in top_by_avg.itertuples()
    ]
    # 陷阱对照：不限最低数的平均分榜（大量 1 评 5.0 的电影霸榜）
    unrated_qual = movie_stats.sort_values("avg_rating", ascending=False).head(10)
    gold["top10_by_avg_no_threshold_note"] = (
        f"不限最低评数时 Top10 平均分全为 5.0 且各自仅 1-2 次评分（共 {int((movie_stats['rating_count'] <= 2).sum())} 部电影评分≤2次）"
    )

    # ---------- 5. 用户活跃度 ----------
    per_user = ratings.groupby("userId")["rating"].count()
    gold["user_activity"] = {
        "ratings_per_user_mean": r2(per_user.mean()),
        "ratings_per_user_median": int(per_user.median()),
        "ratings_per_user_max": int(per_user.max()),
        "most_active_user": int(per_user.idxmax()),
        "users_lt_20_ratings": int((per_user < 20).sum()),
    }

    # ---------- 6. 年度趋势 ----------
    yearly = ratings.groupby("year").agg(count=("rating", "count"), avg=("rating", "mean"))
    gold["yearly"] = {
        str(y): {"rating_count": int(v["count"]), "avg_rating": r2(v["avg"])} for y, v in yearly.iterrows()
    }

    # ---------- 7. 数据质量 ----------
    dup_pairs = int(ratings.duplicated(subset=["userId", "movieId"]).sum())
    gold["data_quality"] = {
        "duplicate_user_movie_pairs": dup_pairs,
        "missing_title": int(movies["title"].isna().sum()),
        "movies_with_genres_na": int(movies["genres"].isna().sum()),
        "tags_unique_users": int(tags["userId"].nunique()),
        "movies_with_multiple_genres": int((movies["genres"].str.count(r"\|") >= 1).sum()),
        "movies_single_genre": int((movies["genres"].str.count(r"\|") == 0).sum()),
    }

    # ---------- 8. 陷阱题金标 ----------
    doc = genre_stats.loc["Documentary"]
    horror = genre_stats.loc["Horror"]
    gold["trap_genre_quality"] = {
        "documentary": {"avg_rating": r2(doc["avg_rating"]), "rating_count": int(doc["rating_count"])},
        "horror": {"avg_rating": r2(horror["avg_rating"]), "rating_count": int(horror["rating_count"])},
        "note": "两类型平均分差异真实存在，但成因不可由数据断言（自选择偏差/评分人群差异），归因需标推测",
    }
    action = genre_stats.loc["Action"]
    gold["trap_action_totals"] = {
        "action_rating_count_exploded": int(action["rating_count"]),
        "action_sum_rating_exploded": r2(merged[merged["genre"] == "Action"]["rating"].sum()),
        "note": "'总评分'口径歧义：次数 vs 分值之和；且多类型电影在 explode 后计入每个类型，类型间不可加总",
    }

    GOLD.parent.mkdir(exist_ok=True)
    GOLD.write_text(json.dumps(gold, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"gold written → {GOLD}")
    print(json.dumps(gold, ensure_ascii=False, indent=2)[:1500])


if __name__ == "__main__":
    main()
