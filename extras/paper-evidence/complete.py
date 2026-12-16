"""Inspect a sealed phase-3 snapshot and write a separate, unsealed derivative."""

import argparse
import json
import re
import sqlite3
from collections import Counter, defaultdict
from pathlib import Path

import pymupdf
from build import key
from ground import captions, overlap
from layout import read_json, verify
from objects import clean
from panels import PANEL, bounds, remove, replace


def vertical_labels(obj, blocks):
    """A bottom-only crop is suspect when a centered (b) or later follows it."""
    g = obj.get("geometry", {})
    cap, b = g.get("captionBox"), obj["box"]
    if (
        not cap
        or g.get("side") != "below"
        or g.get("state") not in ("aligned", "assigned", "repaired")
        or g.get("duplicateLabel")
        or obj.get("parts")
    ):
        return []
    labels = []
    for x, y, u, v, text, *_ in blocks:
        m = PANEL.match(clean(text))
        if (
            m
            and v <= cap[1] + 2
            and v - y < 26
            and x >= b[0] - 8
            and u <= b[2] + 8
            and abs(x + u - b[0] - b[2]) < (b[2] - b[0]) * 0.42
        ):
            labels.append(
                dict(name=m[1].lower(), text=clean(text), labelBox=[x, y, u, v])
            )
    labels.sort(key=lambda p: p["labelBox"][1])
    if not labels:
        return []
    last = labels[-1]
    if last["name"] not in "bcdef" or not -3 <= last["labelBox"][1] - b[3] <= 36:
        return []
    return labels[-(ord(last["name"]) - 96) :]


def stacked_parts(labels, box, caps, shapes, neighbors):
    """Require a distinct native drawing/raster under each aligned panel label."""
    if len(labels) < 2 or "".join(t["name"] for t in labels) != "abcdef"[: len(labels)]:
        return []
    parts = []
    for mark in labels:
        lab = mark["labelBox"]
        matches = [
            list(r)
            for r in shapes
            if 0 <= lab[1] - r[3] <= 20
            and r[3] - r[1] >= 35
            and overlap(box, r) > 0.85
            and 0.76 < (r[2] - r[0]) / (box[2] - box[0]) < 1.35
            and r[0] <= lab[0]
            and r[2] >= lab[2]
        ]
        if len(matches) != 1:
            return []
        region = bounds([matches[0], lab])
        if parts:
            prev = parts[-1]["box"]
            if (
                not -1 <= region[1] - prev[3] <= 28
                or abs(prev[0] - region[0]) + abs(prev[2] - region[2]) > 24
            ):
                return []
        parts.append(dict(**mark, box=region, basis="pdf_graphics"))
    full = bounds([p["box"] for p in parts])
    if parts[-1]["box"][1] > box[1] + 6 or full[1] >= box[1] - 24:
        return []
    for r in [c["box"] for c in caps] + neighbors:
        if overlap(full, r) > 0.3 and min(r[3], full[3]) - max(r[1], full[1]) > 3:
            return []
    return parts


def table_notes(box, blocks):
    # Keep nearby prose out of the object's mandatory literal fields.
    out = []
    for x, y, u, v, s, *_ in blocks:
        if (
            -2 <= y - box[3] <= 52
            and overlap(box, [x, y, u, v]) > 0.75
            and re.match(r"^(?:notes?\s*[:.]|注[：:]|[*†‡]\s+)", clean(s), re.I)
        ):
            out.append(dict(box=[x, y, u, v], text=clean(s), relation="possible_note"))
    return out


def process(db, entry, pdf):
    rows = defaultdict(list)
    for oid, p, payload, label, refs in db.execute(
        """SELECT e.id,e.page,e.payload,f.label,f.refs FROM evidence e JOIN focus f USING(id)
        WHERE e.variant='hybrid' AND e.kind IN ('figure','table') AND e.attachment=?""",
        (entry["attachment"],),
    ):
        rows[p].append(
            dict(id=oid, obj=json.loads(payload), label=label, refs=json.loads(refs))
        )
    stats = Counter()
    for p, objects in rows.items():
        page = pdf[p - 1]
        blocks = page.get_text("blocks", sort=True)
        caps = captions([], blocks)
        shapes = None
        for r in objects:
            obj = r["obj"]
            box = obj["box"]
            if obj["kind"] == "table":
                notes = table_notes(box, blocks)
                if not notes:
                    continue
                obj["notes"] = notes
                stats["notes"] += 1
            else:
                marks = vertical_labels(obj, blocks)
                if not marks or not r["label"]:
                    continue
                if shapes is None:
                    shapes = list(page.cluster_drawings()) + [
                        v["bbox"] for v in page.get_image_info()
                    ]
                others = [z["obj"]["box"] for z in objects if z is not r]
                parts = stacked_parts(marks, box, caps, shapes, others)
                if parts:
                    replace(
                        db,
                        entry,
                        page,
                        [r],
                        bounds([v["box"] for v in parts]),
                        r["label"],
                        obj["caption"],
                        obj["geometry"]["captionBox"],
                        "stacked_pdf_panels",
                        parts,
                    )
                    remove(db, r)
                    stats["recovered"] += 1
                    continue
                obj["geometry"]["state"] = "incomplete"
                stats["incomplete"] += 1
            db.execute(
                "UPDATE evidence SET payload=? WHERE id=?",
                (json.dumps(obj, ensure_ascii=False), r["id"]),
            )
    return stats


def main():
    ap = argparse.ArgumentParser()
    for name in ("manifest", "source", "dest"):
        ap.add_argument(name, type=Path)
    a = ap.parse_args()
    entries = read_json(a.manifest)
    src = sqlite3.connect(a.source.resolve().as_uri() + "?mode=ro", uri=True)
    meta = dict(src.execute("SELECT * FROM meta"))
    if (
        any(meta.get(k) != "1" for k in ("ready", "panels", "grounding"))
        or meta.get("manifest") != key(json.dumps(entries, sort_keys=True))
        or "completeness" in meta
    ):
        raise ValueError("Expected the matching sealed phase 3 snapshot")
    a.dest.touch(exist_ok=False)
    with sqlite3.connect(a.dest) as db:
        src.backup(db)
        src.close()
        db.execute("DELETE FROM meta WHERE key='ready'")
        db.commit()
        for e in entries:
            with pymupdf.open(verify(e)) as pdf:
                print(e["attachment"], dict(process(db, e, pdf)), flush=True)
        db.execute("INSERT INTO meta VALUES('completeness','1')")


if __name__ == "__main__":
    main()
