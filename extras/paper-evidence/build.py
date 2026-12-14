"""Build a new, local-only evidence snapshot from an immutable Zoteus index copy."""

import argparse
import hashlib
import json
import sqlite3
from collections import defaultdict
from pathlib import Path
import pymupdf
from layout import read_json, verify
from objects import combine, from_layout, from_miner, search_text


def key(data):
    return hashlib.sha256(data.encode("utf-8")).hexdigest()


def initialize(db):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS vectors(digest TEXT PRIMARY KEY,body TEXT NOT NULL,vector BLOB);
        CREATE TABLE IF NOT EXISTS evidence(id TEXT PRIMARY KEY,variant TEXT,kind TEXT,
            item TEXT,attachment TEXT,sha TEXT,page INTEGER,last_page INTEGER,
            digest TEXT,body TEXT,payload TEXT,crop TEXT);
        CREATE INDEX IF NOT EXISTS scope ON evidence(variant,kind);
        CREATE TABLE IF NOT EXISTS crops(id TEXT PRIMARY KEY,png BLOB NOT NULL);
        CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(body,tokenize='unicode61');
        CREATE TABLE IF NOT EXISTS complete(variant TEXT,attachment TEXT,PRIMARY KEY(variant,attachment));
    """)


def add(db, variant, item, page, last, body, details, seq, pdf=None, vector=None):
    kind = details["kind"]
    digest = key(body)
    crop = None
    if pdf is not None:
        box = details["box"]
        area = pymupdf.Rect(*box) & pdf.rect
        if area.is_empty or min(area.width, area.height) < 1:
            return
        crop = key(str([item["sha256"], page, box]))
        if not db.execute("SELECT 1 FROM crops WHERE id=?", (crop,)).fetchone():
            clip = (area + (-2, -2, 2, 2)) & pdf.rect
            scale = min(2.0, 1500 / max(clip.width, clip.height))
            image = pdf.get_pixmap(
                matrix=pymupdf.Matrix(scale, scale), clip=clip, alpha=False
            )
            db.execute("INSERT INTO crops VALUES(?,?)", (crop, image.tobytes("png")))
    db.execute("INSERT OR IGNORE INTO vectors VALUES (?,?,?)", (digest, body, vector))
    oid = key(
        json.dumps(
            [variant, item["attachment"], item["sha256"], page, kind, seq, details],
            sort_keys=True,
        )
    )[:32]
    row = db.execute(
        "INSERT INTO evidence VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            oid,
            variant,
            kind,
            item["key"],
            item["attachment"],
            item["sha256"],
            page,
            last,
            digest,
            body,
            json.dumps(details, ensure_ascii=False),
            crop,
        ),
    )
    db.execute("INSERT INTO words(rowid,body) VALUES(?,?)", (row.lastrowid, body))


def native(db, item, src, base):
    # Exact checks prevent accidentally assigning an old vector to new page text.
    pages = (src.parent / ".zotero-ft-cache").read_text(encoding="utf-8").split("\f")
    if len(pages) != item["pages"]:
        raise ValueError("Full text cache lacks PDF page breaks")
    pages = [" ".join(p.split()) for p in pages]
    text, offsets = "", []
    for i, p in enumerate(pages, 1):
        if not p:
            continue
        text += " " if text else ""
        offsets.append((i, len(text), len(text) + len(p)))
        text += p
    rows = base.execute(
        "SELECT id,text,vector FROM passages WHERE source='fulltext' AND item_key=? ORDER BY pid",
        (item["key"],),
    )
    start = -1
    for i, (pid, body, vec) in enumerate(rows):
        start = text.find(body, start + 1)
        if start < 0 or not vec:
            raise ValueError("Mismatch between Zoteus passage and attachment cache")
        hits = [
            p
            for p, left, right in offsets
            if left < start + len(body) and right > start
        ]
        add(
            db,
            "native",
            item,
            hits[0],
            hits[-1],
            body,
            dict(kind="text", passage=pid),
            i,
            vector=vec,
        )
    if start < 0:
        raise ValueError("Full text missing")


def objects(db, item, src, work, variant):
    path = work / item["sha256"]
    layout = from_layout(read_json(path / "layout.json"))
    miner = defaultdict(list)
    if variant == "hybrid":
        for job in read_json(path / "plan.json"):
            output = read_json(path / (job["stem"] + ".json"))
            for n, result in zip(job["pages"], output["pages"], strict=True):
                miner[n].append((job["tier"], result))
    with pymupdf.open(src) as doc:
        for p in doc:
            n = p.number + 1
            extra = []
            for tier, page in miner.get(n, []):
                extra.extend(from_miner(page, p.rect.width, p.rect.height, tier))
            rows = combine(layout[n], extra)
            if rows:
                blocks = p.get_text("blocks", sort=True)
                for seq, o in enumerate(rows):
                    body = search_text(o, blocks)
                    add(db, variant, item, n, n, body, o, seq, pdf=p)


def main():
    p = argparse.ArgumentParser()
    p.add_argument("manifest", type=Path)
    p.add_argument("root", type=Path)
    p.add_argument("snapshot", type=Path)
    p.add_argument("dest", type=Path)
    p.add_argument("variants", nargs="+", choices=["native", "layout", "hybrid"])
    args = p.parse_args()
    if args.dest.resolve() == args.snapshot.resolve():
        raise ValueError("Choose a separate output database")
    items = read_json(args.manifest)
    with (
        sqlite3.connect(
            args.snapshot.resolve().as_uri() + "?mode=ro", uri=True
        ) as base,
        sqlite3.connect(args.dest, timeout=60) as db,
    ):
        if (
            args.dest.stat().st_size
            and db.execute("PRAGMA application_id").fetchone()[0] != 0x5A455631
        ):
            raise ValueError("Not an evidence database")
        db.execute("PRAGMA application_id=0x5A455631")
        initialize(db)
        if db.execute("SELECT 1 FROM meta WHERE key='ready'").fetchone():
            raise ValueError("Refusing to modify a sealed snapshot")
        fingerprint = {
            "manifest": key(json.dumps(items, sort_keys=True)),
            "schema": "1",
            "embedder": base.execute(
                "SELECT value FROM meta WHERE key='embedderId'"
            ).fetchone()[0],
        }
        for k, v in fingerprint.items():
            db.execute("INSERT OR IGNORE INTO meta VALUES(?,?)", (k, v))
            if (
                db.execute("SELECT value FROM meta WHERE key=?", (k,)).fetchone()[0]
                != v
            ):
                raise ValueError("Snapshot changed, choose a new directory")
        for variant in args.variants:
            for entry in items:
                src = verify(entry)
                if db.execute(
                    "SELECT 1 FROM complete WHERE variant=? AND attachment=?",
                    (variant, entry["attachment"]),
                ).fetchone():
                    continue
                with db:
                    if variant == "native":
                        native(db, entry, src, base)
                    else:
                        objects(db, entry, src, args.root, variant)
                    db.execute(
                        "INSERT INTO complete VALUES(?,?)",
                        (variant, entry["attachment"]),
                    )
                print("processed", variant, entry["attachment"], flush=True)
        print(
            db.execute(
                "SELECT variant,kind,count(*) FROM evidence GROUP BY 1,2"
            ).fetchall()
        )
        print(
            "pending vectors",
            db.execute("SELECT count(*) FROM vectors WHERE vector IS NULL").fetchone()[
                0
            ],
        )


if __name__ == "__main__":
    main()
