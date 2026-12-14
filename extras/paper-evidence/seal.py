"""Validate a completed snapshot before installing it read-only."""

import argparse
import sqlite3
from pathlib import Path
from layout import read_json, verify


def require(value, reason):
    if not value:
        raise ValueError(reason)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("manifest", type=Path)
    parser.add_argument("snapshot", type=Path)
    args = parser.parse_args()
    sources = {
        e["attachment"]: (e["key"], e["sha256"], e["pages"])
        for e in read_json(args.manifest)
    }
    with sqlite3.connect(args.snapshot.resolve().as_uri() + "?mode=rw", uri=True) as db:
        require(
            db.execute("PRAGMA application_id").fetchone()[0] == 0x5A455631,
            "Wrong database",
        )
        require(
            db.execute("PRAGMA integrity_check").fetchone()[0] == "ok",
            "Database corrupt",
        )
        require(
            db.execute(
                "SELECT count(*) FROM vectors WHERE vector IS NULL OR length(vector)=0"
            ).fetchone()[0]
            == 0,
            "Embedding missing",
        )
        require(
            db.execute("SELECT count(distinct length(vector)) FROM vectors").fetchone()[
                0
            ]
            == 1,
            "Mixed embedding sizes",
        )
        require(
            db.execute("SELECT count(*) FROM words").fetchone()
            == db.execute("SELECT count(*) FROM evidence").fetchone(),
            "FTS mismatch",
        )
        meta = dict(db.execute("SELECT key,value FROM meta"))
        require(
            meta.get("schema") == "2"
            and meta.get("sourceMode") in ("fixture", "library"),
            "Enrich sources first",
        )
        registered = {
            a: (i, sha, name) for a, i, sha, name in db.execute("SELECT * FROM sources")
        }
        require(
            registered
            == {
                e["attachment"]: (e["key"], e["sha256"], verify(e).name)
                for e in read_json(args.manifest)
            },
            "Source registry mismatch",
        )
        require(
            not db.execute("""SELECT 1 FROM evidence e LEFT JOIN focus f ON f.id=e.id
                   LEFT JOIN vectors fv ON f.digest=fv.digest LEFT JOIN vectors v ON v.digest=e.digest
                   WHERE v.digest IS NULL OR (e.kind!='text' AND fv.digest IS NULL)""").fetchone(),
            "Missing focus or passage",
        )
        variants = ["layout", "hybrid"]
        if meta["sourceMode"] == "library":
            variants.append("native")
        for v in variants:
            done = db.execute("SELECT attachment FROM complete WHERE variant=?", (v,))
            require({k for (k,) in done} == set(sources), "Incomplete variant: " + v)
        for a, i, sha, p, q in db.execute(
            "SELECT attachment,item,sha,page,last_page FROM evidence"
        ):
            require(
                a in sources
                and sources[a][:2] == (i, sha)
                and 1 <= p <= q <= sources[a][-1],
                "Bad locator",
            )
        require(
            not db.execute(
                "SELECT 1 FROM evidence WHERE kind!='text' AND (crop IS NULL OR crop NOT IN (SELECT id FROM crops))"
            ).fetchone(),
            "Missing crop",
        )
        db.execute("INSERT OR REPLACE INTO meta VALUES('ready','1')")


if __name__ == "__main__":
    main()
