"""Bind stored PDFs and index explicit in-paper cross references in an offline copy."""

import argparse
from collections import Counter, defaultdict
import json
from pathlib import Path
import re
import sqlite3

from build import key
from layout import read_json, verify
from objects import clean

NUMBER = r"(?:[A-Z]?[0-9]{1,3}(?:\.[0-9]{1,2})?[a-z]?|[IVXLCDM]{1,7})"
PREFIX = {
    "figure": r"(?:fig(?:ure)?s?\.?|图)",
    "table": r"(?:tab(?:le)?s?\.?|表)",
    "formula": r"(?:eq(?:uation)?s?\.?|公式|式)",
}
MENTION = {
    k: re.compile(r"(?<![a-z])" + v + r"\s*\(?\s*(" + NUMBER + r")(?!\w)", re.I)
    for k, v in PREFIX.items()
}
TAG = re.compile(r"\\tag\*?\s*\{\s*\(?\s*(" + NUMBER + r")\s*\)?\s*\}")
TRAILING = re.compile(r"\(\s*(" + NUMBER + r")\s*\)\s*[.,]?$")
BARE = re.compile(
    r"\b(?:from|using|substituting|combining|substitute|in|by|into|of|and|or)\s+\((\d{1,3}[a-z]?)\)",
    re.I,
)


def number(kind, obj):
    if kind != "formula":
        m = MENTION[kind].match(obj.get("caption", ""))
        return m[1].lower() if m else None
    tags = TAG.findall(obj.get("latex", ""))
    raw = TRAILING.search(obj.get("raw", ""))
    labels = {s.lower() for s in tags}
    if raw:
        labels.add(raw[1].lower())
    return next(iter(labels)) if len(labels) == 1 else None


def paragraphs(doc):
    refs, prose = defaultdict(list), defaultdict(list)
    for block in doc["texts"]:
        if (
            block["label"] not in {"text", "list_item", "paragraph"}
            or len(block["prov"]) != 1
        ):
            continue
        where = block["prov"][0]
        page = where["page_no"]
        b = where["bbox"]
        h = doc["pages"][str(page)]["size"]["height"]
        top, bottom = b["t"], b["b"]
        if b["coord_origin"] == "BOTTOMLEFT":
            top, bottom = h - top, h - bottom
        box = [b["l"], top, b["r"], bottom]
        text = clean(block["text"])
        if len(text) < 12:
            continue
        prose[page].append((box, text))
        for kind, regex in [*MENTION.items(), ("formula", BARE)]:
            for match in regex.finditer(text):
                if text[: match.start()].endswith(("Fig. ", "Eq. ", "Table ")):
                    continue
                sample = text[max(0, match.start() - 150) : match.end() + 185]
                refs[kind, match[1].lower()].append(
                    dict(
                        page=page,
                        box=box,
                        mention=match[0],
                        text=sample,
                        rule="context" if regex is BARE else "explicit",
                    )
                )
    return refs, prose


def intro(box, blocks):
    # A local hint for retrieval, never exposed as an explicit citation.
    x, y, r, _ = box
    matches = [
        (y - b, t[-220:])
        for (left, _, u, b), t in blocks
        if -3 <= y - b < 55 and min(u, r) - max(left, x) > 0.25 * (r - x)
    ]
    return min(matches)[1] if matches else ""


def describe(kind, obj, label, lead, links):
    name = {"formula": "Equation", "figure": "Figure", "table": "Table"}[kind]
    main = obj.get("caption", "")
    if kind == "formula":
        raw = obj.get("raw", "")
        latex = re.sub(
            r"(?<=\d)\s+(?=[\d.])|(?<=\.)\s+(?=\d)", "", obj.get("latex", "")
        )
        simplified = re.sub(
            r"\\(?:left|right|mathbf|mathcal|begin|end|mathrm|boldsymbol|operatorname)|[{}_^&\\]",
            " ",
            latex,
        )
        main = clean(" ".join([lead, raw[:240], simplified[:330]]))
    if kind == "table":
        main += " " + " ".join(" ".join(row) for row in obj["grid"])[:750]
    return clean(" ".join([name, label or "", main, *[x["text"] for x in links[:2]]]))[
        :1280
    ]


def enrich(db, entry, doc):
    refs, prose = paragraphs(doc)
    patterns = Counter()
    rows = []
    for oid, variant, page, kind, body in db.execute(
        "SELECT id,variant,page,kind,payload FROM evidence WHERE attachment=? AND kind!='text'",
        (entry["attachment"],),
    ):
        obj = json.loads(body)
        label = number(kind, obj)
        patterns[variant, kind, label] += 1
        rows.append((oid, variant, page, kind, obj, label))
    for oid, variant, page, kind, obj, label in rows:
        links = []
        unique = label and patterns[variant, kind, label] == 1
        if unique:
            choices = sorted(
                refs[kind, label],
                key=lambda x: (x["rule"] != "explicit", abs(x["page"] - page)),
            )
            seen = set()
            for ref in choices:
                ident = (ref["page"], tuple(ref["box"]))
                if ident not in seen:
                    links.append(ref)
                    seen.add(ident)
                if len(links) >= 6:
                    break
        lead = intro(obj["box"], prose[page]) if kind == "formula" else ""
        focus = describe(kind, obj, label, lead, links)
        digest = key(focus)
        db.execute("INSERT OR IGNORE INTO vectors VALUES(?,?,NULL)", (digest, focus))
        db.execute(
            "INSERT INTO focus VALUES(?,?,?,?,?)",
            (oid, digest, label, json.dumps(links, ensure_ascii=False), lead),
        )


def main():
    p = argparse.ArgumentParser()
    p.add_argument("manifest", type=Path)
    p.add_argument("work", type=Path)
    p.add_argument("snapshot", type=Path)
    p.add_argument(
        "--fixture",
        action="store_true",
        help="Offline evaluation only. Suppress Zotero deep links.",
    )
    args = p.parse_args()
    items = read_json(args.manifest)
    with sqlite3.connect(args.snapshot.resolve().as_uri() + "?mode=rw", uri=True) as db:
        meta = dict(db.execute("SELECT key,value FROM meta"))
        if (
            meta.get("manifest") != key(json.dumps(items, sort_keys=True))
            or meta.get("schema") != "1"
            or db.execute("PRAGMA application_id").fetchone()[0] != 0x5A455631
        ):
            raise ValueError(
                "Choose an unmodified version-one staging copy and its matching manifest"
            )
        db.execute("DELETE FROM meta WHERE key='ready'")
        db.execute(
            "CREATE TABLE sources(attachment TEXT PRIMARY KEY,item TEXT,sha TEXT,filename TEXT)"
        )
        db.execute(
            "CREATE TABLE focus(id TEXT PRIMARY KEY,digest TEXT,label TEXT,refs TEXT,lead TEXT)"
        )
        for entry in items:
            src = verify(entry)
            if (
                src.parent.name != entry["attachment"]
                or src.parent.parent.name != "storage"
            ):
                raise ValueError("Only stored attachments are supported")
            db.execute(
                "INSERT INTO sources VALUES(?,?,?,?)",
                (entry["attachment"], entry["key"], entry["sha256"], src.name),
            )
            enrich(db, entry, read_json(args.work / entry["sha256"] / "layout.json"))
        db.execute("UPDATE meta SET value='2' WHERE key='schema'")
        db.execute(
            "INSERT INTO meta VALUES('sourceMode',?)",
            ("fixture" if args.fixture else "library",),
        )
        print(
            db.execute("""SELECT variant,kind,count(*),count(label),sum(refs!='[]') FROM evidence
                     JOIN focus USING(id) GROUP BY variant,kind""").fetchall()
        )
        print(
            "pending vectors",
            db.execute("SELECT count(*) FROM vectors WHERE vector IS NULL").fetchone()[
                0
            ],
        )


if __name__ == "__main__":
    main()
