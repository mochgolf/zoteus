"""Evaluate ID-only runs against locked, object-level judgments. No retrieval code."""

import argparse
import csv
import json
from pathlib import Path
from statistics import median


def judge(gold, records):
    if set(gold) != set(records):
        raise ValueError("Run and judgments must cover exactly the same question IDs")
    for tid, target in gold.items():
        result = records[tid]
        hits = result["hits"]
        positive = target["answer"]
        if len({(h["a"], h["p"]) for h in hits}) != len(hits):
            raise ValueError("Repeated page")

        def rank(predicate):
            return next(
                (j for j, h in enumerate(hits, 1) if positive and predicate(h)), 0
            )

        page = rank(lambda h: h["a"] == target["a"] and h["p"] == target["p"])
        located = rank(lambda h: h["id"] == target["oid"])
        expanded = rank(
            lambda h: (
                h["id"] == target["oid"] or target["oid"] in h.get("peers", [])[:3]
            )
        )
        usable = located if target.get("usable") else 0
        yield dict(
            id=tid,
            kind=target["kind"],
            group=target["group"],
            positive=int(positive),
            returned=int(bool(hits)),
            page=page,
            located=located,
            usable=usable,
            expanded=expanded if target.get("usable") else 0,
            false_positive=int(not positive and bool(hits)),
            wrong_first=int(positive and bool(hits) and usable != 1),
            ms=round(1000 * result["seconds"], 2),
        )


def summarize(rows):
    yes = [r for r in rows if r["positive"]]
    no = [r for r in rows if not r["positive"]]
    return dict(
        yes=len(yes),
        no=len(no),
        **{
            k + str(n): sum(0 < r[k] <= n for r in yes)
            for k in ("usable", "page", "located", "expanded")
            for n in (1, 3, 5)
        },
        returned=sum(r["returned"] for r in yes),
        wrong_first=sum(r["wrong_first"] for r in yes),
        fp=sum(r["false_positive"] for r in no),
        median_ms=round(median(r["ms"] for r in rows), 1),
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("gold", type=Path)
    parser.add_argument("runs", nargs="+", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    args.out.mkdir(exist_ok=True)
    gold = json.loads(args.gold.read_text())
    summary = {}
    for path in args.runs:
        rows = list(judge(gold, json.loads(path.read_text())))
        summary[path.stem] = {}
        for group in dict.fromkeys(
            ["all", "formula", "table", "figure", *[r["group"] for r in rows]]
        ):
            subset = [r for r in rows if group in ("all", r["kind"], r["group"])]
            if subset:
                summary[path.stem][group] = summarize(subset)
        with (args.out / (path.stem + ".csv")).open("w", encoding="utf-8-sig") as f:
            writer = csv.DictWriter(f, fieldnames=rows[0].keys())
            writer.writeheader()
            writer.writerows(rows)
        print(path.stem, summary[path.stem]["all"])
    (args.out / "summary.json").write_text(
        json.dumps(summary, ensure_ascii=False, indent=2)
    )


if __name__ == "__main__":
    main()
