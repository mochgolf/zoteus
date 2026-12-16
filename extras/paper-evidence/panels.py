"""Refine a sealed grounded snapshot using the original page coordinates."""

import argparse
import json
import re
import sqlite3
from collections import Counter, defaultdict
from pathlib import Path

import pymupdf
from build import add, key
from enrich import describe
from ground import anchor, captions, overlap, vector
from layout import read_json, verify
from objects import clean

PANEL = re.compile(r"^\(([a-z])\)\s+(.{2,})", re.IGNORECASE)


def bounds(boxes):
    return [fn(x[i] for x in boxes) for i, fn in enumerate((min, min, max, max))]


def area(box):
    return max(0, box[2] - box[0]) * max(0, box[3] - box[1])


def native_parts(box, capbox, blocks):
    """Include PDF labels even if an extractor calls them ordinary text."""
    labels = {}
    for block in blocks:
        x, y, u, v = block[:4]
        line = clean(block[4])
        match = PANEL.match(line)
        if (
            not match
            or y < box[1]
            or v > capbox[1] + 3
            or y < box[3] - 60
            or not box[0] - 6 <= (x + u) / 2 <= box[2] + 6
            or v - y > 65
        ):
            continue
        name = match[1].lower()
        if name in labels:
            return []
        labels[name] = {"name": name, "text": line, "labelBox": list(block[:4])}
    out = sorted(labels.values(), key=lambda x: x["labelBox"][0])
    if len(out) < 2 or [x["name"] for x in out] != list(
        "abcdefghijklmnopqrstuvwxyz"[: len(out)]
    ):
        return []
    if max(v["labelBox"][1] for v in out) - min(v["labelBox"][1] for v in out) > 13:
        return []
    left = box[0]
    for i, v in enumerate(out):
        x, y, u, _ = v["labelBox"]
        if i + 1 < len(out) and u > out[i + 1]["labelBox"][0] + 2:
            return []
        right = (u + out[i + 1]["labelBox"][0]) / 2 if i + 1 < len(out) else box[2]
        if right - left < 20 or y - box[1] < 18:
            return []
        v["box"] = [left, box[1], right, min(box[3], y)]
        v["basis"] = "caption_midpoints"
        left = right
    return out


def split(row, caps, occupied):
    """Require separate, sequential captions. Quarantine uncertain merged regions."""
    obj = row["obj"]
    b = obj["box"]
    g = obj.get("geometry", {})
    if (
        not row["label"]
        or not row["label"].isdigit()
        or g.get("side") != "below"
        or g.get("state") not in ("assigned", "aligned", "repaired")
    ):
        return None
    inside = [
        c
        for c in caps
        if c["kind"] == "figure"
        and c["label"] != row["label"]
        and overlap(b, c["box"]) > 0.6
        and b[1] + 14 < c["box"][1]
        and c["box"][3] < b[3] - 14
    ]
    if not inside:
        return None
    inside.sort(key=lambda c: c["box"][1])
    if (
        len(inside) > 3
        or [c["label"] for c in inside]
        != [str(int(row["label"]) - i) for i in range(len(inside), 0, -1)]
        or any(c["label"] in occupied for c in inside)
    ):
        return []
    parts = []
    top = b[1]
    for c in inside:
        x, y, u, v = c["box"]
        if (
            y - top < 30
            or v - y > 55
            or u - x < 0.32 * (b[2] - b[0])
            or abs(x + u - b[0] - b[2]) > 0.45 * (b[2] - b[0])
        ):
            return []
        parts.append(([b[0], top, b[2], y - 2], c["label"], c["text"], c["box"]))
        top = v + 2
    if b[3] - top < 30:
        return []
    parts.append(
        ([b[0], top, b[2], b[3]], row["label"], obj["caption"], g["captionBox"])
    )
    return parts


def panel_union(row, rows, caps, words):
    """Only join explicitly lettered, nearby panels with one shared caption."""
    g = row["obj"].get("geometry", {})
    if g.get("state") not in ("aligned", "assigned") or g.get("side") != "below":
        return []
    b = row["obj"]["box"]
    cb = g["captionBox"]
    nearby = []
    for r in rows:
        if r is not row and (
            r["label"] or r["obj"].get("geometry", {}).get("state") != "unlocated"
        ):
            continue
        x, y, u, v = r["obj"]["box"]
        if v > cb[1] + 3 or v < cb[1] - 520 or max(x - b[2], b[0] - u) > 48:
            continue
        tags = [
            w
            for w in words
            if re.fullmatch(r"\(?[a-i]\)", w[4])
            and abs(w[0] - x) < 24
            and abs(w[1] - y) < 18
        ]
        if len(tags) != 1:
            continue
        tag = tags[0]
        nearby.append(
            (
                r,
                {
                    "name": tag[4].strip("()"),
                    "box": bounds([[x, y, u, v], list(tag[:4])]),
                    "basis": "layout",
                    "labelBox": list(tag[:4]),
                },
            )
        )
    group = [t for t in nearby if t[0] is row]
    if not group:
        return []
    for _ in range(len(nearby)):
        for other in nearby:
            if other in group:
                continue
            x, y, u, v = other[1]["box"]
            if any(
                max(x - c, v0 - u, y - d, w - v) <= 24
                for _, entry in group
                for v0, w, c, d in [entry["box"]]
            ):
                group.append(other)
    group.sort(key=lambda t: t[1]["name"])
    if (
        not 2 <= len(group) <= 9
        or "".join(t[1]["name"] for t in group) != "abcdefghi"[: len(group)]
    ):
        return []
    boxes = [t[1]["box"] for t in group]
    bb = bounds(boxes)
    if not 0.67 * area(bb) <= sum(map(area, boxes)) <= 1.08 * area(bb):
        return []
    if any(
        overlap(c["box"], bb) > 0.3 and bb[1] < c["box"][1] < bb[3] - 4 for c in caps
    ):
        return []
    return group


def replace(db, entry, page, parents, box, label, caption, capbox, rule, parts):
    original = next((p for p in parents if p["label"] == label), None)
    refs = original["refs"] if original else []
    geometry = {
        "state": "grouped" if parts else "aligned",
        "side": "below",
        "captionBox": capbox,
        "method": rule,
        "parents": [p["id"] for p in parents],
    }
    obj = {
        "kind": "figure",
        "box": box,
        "parser": rule,
        "caption": caption,
        "geometry": geometry,
    }
    if parts:
        obj["parts"] = parts
        if all(v.get("text") for v in parts):
            obj["panelText"] = [v["text"] for v in parts]
    body = clean("figure " + caption)
    add(db, "hybrid", entry, page.number + 1, page.number + 1, body, obj, rule, page)
    found = db.execute(
        "SELECT id FROM evidence WHERE variant='hybrid' AND attachment=? AND page=? AND payload=?",
        (entry["attachment"], page.number + 1, json.dumps(obj, ensure_ascii=False)),
    ).fetchone()
    if not found:
        raise ValueError("Failed to bind derived crop")
    oid = found[0]
    digest = vector(db, describe("figure", obj, label, "", refs))
    db.execute(
        "INSERT INTO focus VALUES(?,?,?,?,?)",
        (oid, digest, label, json.dumps(refs), ""),
    )
    db.execute(
        "INSERT INTO anchors VALUES(?,?)",
        (oid, vector(db, anchor("figure", obj, "", []))),
    )
    return oid


def remove(db, row):
    params = (row["id"],)
    db.execute(
        "DELETE FROM words WHERE rowid=(SELECT rowid FROM evidence WHERE id=?)", params
    )
    for table in ("focus", "anchors", "evidence"):
        db.execute("DELETE FROM " + table + " WHERE id=?", params)


def process(db, entry, pdf):
    by_page = defaultdict(list)
    for oid, p, payload, label, refs in db.execute(
        """SELECT e.id,e.page,e.payload,f.label,f.refs FROM evidence e
        JOIN focus f USING(id) WHERE e.variant='hybrid' AND e.kind='figure' AND e.attachment=?""",
        (entry["attachment"],),
    ):
        by_page[p].append(
            {
                "id": oid,
                "label": label,
                "obj": json.loads(payload),
                "refs": json.loads(refs),
            }
        )
    occupied = {r["label"] for rows in by_page.values() for r in rows if r["label"]}
    counts = Counter()
    for p, rows in by_page.items():
        page = pdf[p - 1]
        blocks = page.get_text("blocks", sort=True)
        caps = captions([], blocks)
        words = page.get_text("words")
        used = set()
        # Shared panel titles cannot disambiguate two figures on one page.
        # Retain the labels for reading while preserving distinct caption vectors.
        panel_keys = Counter()
        updates = []

        for r in sorted(rows, key=lambda a: not a["label"]):
            if r["id"] in used:
                continue
            obj = r["obj"]
            g = obj.get("geometry", {})
            box = obj["box"]
            cap = g.get("captionBox")
            if not cap or g.get("duplicateLabel"):
                continue
            slices = split(r, caps, occupied)
            if slices:
                for b, lab, text, cb in slices:
                    replace(
                        db, entry, page, [r], b, lab, text, cb, "split_at_caption", []
                    )
                    occupied.add(lab)
                remove(db, r)
                counts["split"] += 1
                continue
            if slices == []:
                g["state"] = "cross_caption"
                counts["uncertain"] += 1
            else:
                group = panel_union(
                    r, [v for v in rows if v["id"] not in used], caps, words
                )
                if group:
                    parts = [v for _, v in group]
                    group = [r0 for r0, _ in group]
                    replace(
                        db,
                        entry,
                        page,
                        group,
                        bounds([x["box"] for x in parts]),
                        r["label"],
                        obj["caption"],
                        cap,
                        "column_panels",
                        parts,
                    )
                    for v in group:
                        used.add(v["id"])
                        remove(db, v)
                    counts["union"] += 1
                    continue
                parts = (
                    native_parts(box, cap, blocks)
                    if g.get("side") == "below" and r["label"]
                    else []
                )
                if not parts:
                    continue
                obj["parts"] = parts
                obj["panelText"] = [v["text"] for v in parts]
                title = tuple(obj["panelText"])
                panel_keys[title] += 1
                updates.append((r["id"], title, obj))
                counts["labels"] += 1
            db.execute(
                "UPDATE evidence SET payload=? WHERE id=?",
                (json.dumps(obj, ensure_ascii=False), r["id"]),
            )
        for oid, title, data in updates:
            if panel_keys[title] == 1:
                new = vector(db, anchor("figure", data, "", []))
                db.execute("INSERT OR REPLACE INTO anchors VALUES(?,?)", (oid, new))
    return counts


def main():
    parser = argparse.ArgumentParser()
    for arg in ["manifest", "source", "destination"]:
        parser.add_argument(arg, type=Path)
    a = parser.parse_args()
    entries = read_json(a.manifest)
    src = sqlite3.connect(a.source.resolve().as_uri() + "?mode=ro", uri=True)
    meta = dict(src.execute("select key,value from meta"))
    if (
        meta.get("ready") != "1"
        or meta.get("grounding") != "1"
        or meta.get("schema") != "2"
        or "panels" in meta
        or meta.get("manifest") != key(json.dumps(entries, sort_keys=True))
    ):
        raise ValueError("Expected a matching sealed grounded snapshot")
    a.destination.touch(exist_ok=False)
    with sqlite3.connect(a.destination) as db:
        src.backup(db)
        src.close()
        db.execute("DELETE FROM meta WHERE key='ready'")
        db.commit()
        for entry in entries:
            with pymupdf.open(verify(entry)) as pdf:
                print(entry["attachment"], dict(process(db, entry, pdf)), flush=True)
        db.execute("INSERT INTO meta VALUES('panels','1')")


if __name__ == "__main__":
    main()
