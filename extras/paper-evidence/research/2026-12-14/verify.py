"""Recompute the public pilot counts and paired paper bootstrap using Python 3.12."""

from collections import defaultdict
import csv
import random
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT.parents[1]))
from evaluate import summarize  # noqa: E402


def read(name):
    with (ROOT / name).open(encoding="utf-8", newline="") as file:
        return list(csv.DictReader(file))


def check(ok, message):
    if not ok:
        raise ValueError(message)


def bootstrap(pairs, k):
    clusters = defaultdict(list)
    for arms in pairs.values():
        old, new = arms["before"], arms["balanced"]
        if old["positive"]:
            clusters[old["paper"]].append(
                int(0 < new["usable"] <= k) - int(0 < old["usable"] <= k)
            )
    papers = list(clusters.values())
    changes = [v for paper in papers for v in paper]
    rng = random.Random(20261214 + k)
    draws = []
    for _ in range(10000):
        picked = rng.choices(papers, k=len(papers))
        draws.append(100 * sum(map(sum, picked)) / sum(map(len, picked)))
    draws.sort()
    return [
        changes.count(1),
        changes.count(-1),
        changes.count(0),
        len(papers),
        round(100 * sum(changes) / len(changes), 2),
        round(draws[249], 2),
        round(draws[9749], 2),
    ]


def main():
    names = {"regression": "回归", "holdout": "盲测"}
    arms = {"before", "explore", "balanced", "strict"}
    pairs = {batch: defaultdict(dict) for batch in names}
    groups = defaultdict(list)
    data = read("p0-ranks.csv")
    for row in data:
        for field in (
            "positive",
            "returned",
            "page",
            "located",
            "usable",
            "expanded",
            "false_positive",
            "wrong_first",
        ):
            row[field] = int(row[field])
        row["ms"] = float(row["ms"])
        batch, arm, q = row["batch"], row["arm"], row["id"]
        check(arm in arms and arm not in pairs[batch][q], (batch, arm, q))
        check(row["false_positive"] == int(not row["positive"] and row["returned"]), q)
        check(
            row["wrong_first"]
            == int(row["positive"] and row["returned"] and row["usable"] != 1),
            q,
        )
        check(not row["usable"] or row["usable"] == row["located"], q)
        check(bool(row["paper"]) == bool(row["positive"]), q)
        pairs[batch][q][arm] = row
        for group in ("all", row["group"], row["kind"]):
            groups[batch, arm, group].append(row)
    for batch, count in (("regression", 100), ("holdout", 72)):
        check(len(pairs[batch]) == count, batch)
        for q, runs in pairs[batch].items():
            check(set(runs) == arms, q)
            for key in ("paper", "kind", "group", "positive"):
                check(len({r[key] for r in runs.values()}) == 1, (q, key))
    expected = read("p0-summary.csv")
    for row in expected:
        key = tuple(row.pop(k) for k in ("batch", "arm", "group"))
        actual = summarize(groups.pop(key))
        check(actual == {k: float(v) for k, v in row.items()}, key)
    check(not groups, "Missing summary groups")
    paired = read("paired.csv")
    for batch, label in names.items():
        for k in (1, 3):
            [row] = [r for r in paired if r["批次"] == label and int(r["前几条"]) == k]
            check(
                bootstrap(pairs[batch], k)
                == [float(x) for x in list(row.values())[2:]],
                (label, k),
            )
    for arm in sorted(arms):
        content = [int(t[arm]["content_rank"]) for t in pairs["holdout"].values()]
        print(
            arm,
            "holdout sensitivity at 1 and 3",
            *(sum(0 < r <= k for r in content) for k in (1, 3)),
        )
    print(
        f"Checked {len(data)} ranks, {len(expected)} group summaries and {len(paired)} paired estimates."
    )


if __name__ == "__main__":
    main()
