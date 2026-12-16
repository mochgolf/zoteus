"""Prepare a derivative for phase 2. Never open a sealed input for writing."""

import argparse
import json
import re
import sqlite3
from collections import Counter, defaultdict
from pathlib import Path

import pymupdf
from build import add, key
from enrich import describe, number, paragraphs
from layout import read_json, verify
from objects import clean, search_text
from objects import overlap as box_overlap

HEAD = re.compile(
    r"^(fig(?:ure)?|tab(?:le)?)\.?\s*([0-9]{1,3}(?:\.\d+)?[a-z]?|[IVXLCDM]{1,7})(?!\w)\s*(.*)$",
    re.IGNORECASE,
)
PANEL = re.compile(r"^\([a-z]\)\s", re.IGNORECASE)


def layout_box(doc, part):
    b = part["bbox"]
    y, v = b["t"], b["b"]
    if b["coord_origin"] == "BOTTOMLEFT":
        height = doc["pages"][str(part["page_no"])]["size"]["height"]
        y, v = height - y, height - v
    return [round(x, 3) for x in [b["l"], y, b["r"], v]]


def overlap(a, b):
    width = max(0, min(a[2], b[2]) - max(a[0], b[0]))
    return width / max(1, min(a[2] - a[0], b[2] - b[0]))


def split_table_heading(raw, box, entries):
    """A label line can be missing from layout text. Require both views of the title."""
    first, sep, rest = raw.strip().partition("\n")
    heading = HEAD.match(clean(first))
    if not sep or not heading or heading[3] or not heading[1].lower().startswith("tab"):
        return False
    title = clean(rest)
    return bool(title) and any(
        kind in ("text", "caption") and text == title and box_overlap(b, box) >= 0.5
        for kind, text, b in entries
    )


def captions(entries, blocks):
    # Prefer labeled caption blocks. Exclude ordinary prose that merely starts with a figure reference.
    out = []
    for kind, raw, box in entries + [("pdf", b[4], list(b[:4])) for b in blocks]:
        text = clean(raw) if kind == "pdf" else raw
        if kind not in ("caption", "pdf"):
            continue
        m = HEAD.match(text)
        if not m or re.match(
            r"^(shows?|summari[sz]es?|presents?|illustrates?|gives?|reports?|depicts?|is|and|where|in|we)\b",
            m[3],
            re.IGNORECASE,
        ):
            continue
        if kind == "pdf" and (
            box[3] - box[1] > 105
            or not (re.match(r"^[.:|–—-]", m[3]) or split_table_heading(raw, box, entries))
        ):
            continue
        label = m[2].lower()
        typ = "figure" if m[1].lower().startswith("fig") else "table"
        if any(
            c["label"] == label
            and typ == c["kind"]
            and abs(box[1] - c["box"][1]) < 9
            and overlap(box, c["box"]) > 0.45
            for c in out
        ):
            continue
        out.append(
            {"kind": typ, "label": label, "text": text, "box": box, "source": kind}
        )
    return out


def neighbors(kind, box, label, caps):
    # Conventional figure captions follow their image. Tables can go either way.
    # Don't cross columns, or let a label above an image beat a plausible label below it.
    candidates = []
    for c in caps:
        b = c["box"]
        common = overlap(box, b)
        if c["kind"] != kind or common < 0.42:
            continue
        below = b[1] - box[3]
        above = box[1] - b[3]
        follows = below >= above
        gap = max(below, above)
        if gap < -14 or gap > (97 if kind == "figure" and follows else 44):
            continue
        if not follows and kind == "figure" and c["label"] != label:
            continue
        skew = abs((box[0] + box[2]) - (b[0] + b[2])) / max(
            1, box[2] - box[0] + b[2] - b[0]
        )
        cost = max(0, gap) + 26 * skew + 19 * (1 - common)
        cost += 52 if kind == "figure" and not follows else 0
        cost += 6 if c["source"] == "pdf" else 0
        cost -= 4 if c["label"] == label else 0
        candidates.append((cost, c, gap, "below" if follows else "above"))
    return candidates


def choose(kind, label, candidates):
    if not candidates:
        return {"state": "unlocated"}, None
    candidates.sort(key=lambda x: x[0])
    score, cap, gap, side = candidates[0]
    runner = next((v for v in candidates if v[1]["label"] != cap["label"]), None)
    proof = {
        "captionBox": cap["box"],
        "side": side,
        "gap": round(gap, 2),
        "source": cap["source"],
    }
    if runner and runner[0] - score < 12:
        return dict(
            proof, state="ambiguous", alternatives=[cap["label"], runner[1]["label"]]
        ), None
    if label and cap["label"] != label:
        # Only displace a machine caption with a geometrically supported, independent caption.
        corroborated = side in ("left", "right") or (
            cap["source"] == "caption"
            and (side == "below" or kind == "table")
            and gap <= 38
        )
        if not corroborated or (kind == "table" and runner):
            return dict(
                proof, state="ambiguous", alternatives=[label, cap["label"]]
            ), None
        return dict(proof, state="repaired", priorLabel=label), cap
    return dict(proof, state="aligned" if label else "assigned"), cap


def align(kind, box, label, caps):
    return choose(kind, label, neighbors(kind, box, label, caps))


def align_tables(rows, caps):
    """Reserve uncontested titles before resolving adjacent rows on the same page."""
    boxes = [r["obj"]["box"] for r in rows]
    edges = [neighbors("table", b, r["label"], caps) for b, r in zip(boxes, rows)]
    vertical = {tuple(c["box"]) for options in edges for _, c, *_ in options}
    for c in caps:
        x, y, u, v = c["box"]
        if c["kind"] != "table" or tuple(c["box"]) in vertical:
            continue
        # Only standalone, top-aligned side captions. A title over another
        # column belongs in its vertical candidate set, never in this one.
        for options, (l, t, r, b) in zip(edges, boxes):
            gap = max(x - r, l - u)
            if not (0 <= gap <= 24 and abs(y - t) <= 12 and v - y >= 0.5 * (b - t)):
                continue
            if v > b + 12 or any(box_overlap(c["box"], q) for q in boxes):
                continue
            options.append((gap + abs(y - t), c, gap, "right" if x >= r else "left"))

    # Constraint propagation, independent of row order. Never break a tie
    # by label sequence or let two forced claims on one title win by order.
    while True:
        reserved = {tuple(e[0][1]["box"]) for e in edges if len(e) == 1}
        remaining = [
            [z for z in e if tuple(z[1]["box"]) not in reserved] if len(e) > 1 else e
            for e in edges
        ]
        if remaining == edges:
            break
        edges = remaining
    matches = [choose("table", r["label"], e) for r, e in zip(rows, edges)]
    claims = Counter(tuple(p["captionBox"]) for p, _ in matches if "captionBox" in p)
    for row, (proof, cap) in zip(rows, matches):
        if claims[tuple(proof.get("captionBox", ()))] > 1:
            proof["state"], cap = "ambiguous", None
        bind_caption(row, proof, cap)


def bind_caption(row, proof, cap):
    row.update(proof=proof, cap=cap)
    row["obj"]["geometry"] = proof
    if cap and cap["label"] != row["label"]:
        row["label"] = cap["label"]
        row["obj"]["caption"] = cap["text"]
        row["updated"] = True


def table_prose(blocks, rows, caps):
    """Retain nearby explanations outside physical tables and their titles."""
    occupied = [r["obj"]["box"] for r in rows] + [
        c["box"] for c in caps if c["kind"] == "table"
    ]
    return [
        b for b in blocks if not any(box_overlap(b, area) >= 0.5 for area in occupied)
    ]


def formula_region(obj, label, words, page):
    """Keep the full display for reading. Localize the expression separately
    only when the native PDF confirms a detached right-hand equation number."""
    l, t, r, b = obj["box"]
    inside = [
        w for w in words if l <= (w[0] + w[2]) / 2 <= r and t <= (w[1] + w[3]) / 2 <= b
    ]
    tags = [w for w in inside if w[4].lower() == f"({label})"]
    if len(tags) != 1 or len(inside) < 3:
        return
    tag = tags[0]
    h = b - t
    if not (0 <= r - tag[2] <= h / 2 and t <= tag[1] < tag[3] <= b):
        return
    end = max(w[2] for w in inside if w is not tag)
    if end <= l or tag[0] - end < max(2 * h, 6):
        return
    # Brackets, rules and rasterized symbols can be missing from the text
    # layer. Check the rendered gutter, including superscripts and subscripts.
    edge = end + 2
    gutter = page.get_pixmap(
        clip=pymupdf.Rect(edge, t, tag[0] - 1, b),
        matrix=pymupdf.Matrix(2, 2),
        colorspace=pymupdf.csGRAY,
    )
    if min(gutter.samples, default=0) < 240:
        return
    obj["bodyBox"] = [l, t, round(edge, 3), b]
    obj["numberBox"] = [round(v, 3) for v in tag[:4]]


def formula_context(rows, blocks):
    """Recover missing introductions for retrieval, never for literal checks.

    A PDF paragraph may define the preceding expression and then introduce
    the next one. Keep its first and last sentences separate. Resolve ownership
    against all objects, including those that already have a usable lead.
    """
    hints = defaultdict(list)
    for left, top, right, bottom, raw, *_ in blocks:
        box = [left, top, right, bottom]
        text = clean(re.sub(r"(?<=\w)-\n(?=[a-z])", "", raw))
        sentences = re.split(r"(?<=[.!?。])\s+(?=[A-Z])|(?<=。)(?=\S)", text)
        above = re.match(r"^(?:where\b|in which\b|that is\b|其中|式中)", text, re.I)
        below = re.search(r"(?:[:：]|\b(?:defined as|given by|as follows)|如下|可写为)$", text, re.I)
        if not (above or below) or (above and below and len(sentences) == 1):
            continue
        for follows, sentence in [(True, sentences[0]), (False, sentences[-1])]:
            if not (above if follows else below) or len(sentence) < 12:
                continue
            neighbors = []
            for row in rows:
                bounds = row["obj"]["box"]
                gap = top - bounds[3] if follows else bounds[1] - bottom
                if -2 <= gap <= 32 and overlap(box, bounds) >= 0.5:
                    neighbors.append((gap, row))
            neighbors.sort(key=lambda pair: pair[0])
            if not neighbors:
                continue
            gap, owner = neighbors[0]
            if len(neighbors) > 1 and neighbors[1][0] - gap < 4:
                continue
            if owner["kind"] == "formula":
                hints[owner["old"]].append((follows, gap, sentence))
    return {
        oid: " ".join(s[:180] if follows else s[-180:] for follows, _, s in sorted(parts)[:2])
        for oid, parts in hints.items()
    }


def region(entries, box, caption):
    return [
        t
        for typ, t, b in entries
        if typ == "caption"
        and PANEL.match(t)
        and b[1] >= box[1] - 2
        and b[1] < caption[1]
        and overlap(b, box) > 0.5
    ]


def groups(rows):
    # Assemble adjacent subpanels only if they share a single caption and form a compact cluster.
    matches = defaultdict(list)
    for r in rows:
        if (
            r["kind"] == "figure"
            and r.get("cap")
            and r["proof"]["state"] != "ambiguous"
            and r["proof"]["side"] == "below"
        ):
            matches[(r["page"], r["cap"]["label"])].append(r)
    for rs in matches.values():
        if not 2 <= len(rs) <= 9:
            continue
        boxes = [r["obj"]["box"] for r in rs]
        x, t, u, b = bounds = [
            fn(q[i] for q in boxes) for i, fn in enumerate([min, min, max, max])
        ]
        fill = sum((z - a) * (w - y) for a, y, z, w in boxes) / max(
            1, (u - x) * (b - t)
        )
        if not 0.46 <= fill <= 1.08 or max(q[2] - q[0] for q in boxes) > 0.92 * (u - x):
            continue
        if any(r["proof"]["state"] == "repaired" for r in rs):
            continue
        cap = rs[0]["cap"]["box"]
        if not (x < (cap[0] + cap[2]) / 2 < u) or cap[1] < b - 8:
            continue
        yield rs, bounds


def comparison_columns(grid):
    """Describe observed selection patterns for retrieval only."""
    if len(grid) < 3 or any(len(row) != len(grid[0]) for row in grid):
        return ""
    top = grid[0]
    nested = any(
        s and s == top[i + 1] and grid[1][i] != grid[1][i + 1]
        for i, s in enumerate(top[:-1])
    )
    labels = grid[int(nested)]
    rows = grid[1 + int(nested) :]

    def mark(s):
        # OCR can wrap a check mark in a horizontal table rule.
        token = re.sub(r"^\\overline\{\{(.+)\}\}$", r"\1", s.replace(" ", ""))
        return token in ("✓", "√", "✔", r"\checkmark", r"\sqrt{}")

    selected = [
        i
        for i, col in enumerate(zip(*rows))
        if labels[i] and any(col) and all(not v or mark(v) for v in col)
    ]
    names = [labels[i] for i in selected]
    if len(names) < 2 or len(set(names)) != len(names):
        return ""
    counts = [sum(bool(row[i]) for i in selected) for row in rows]
    if 1 not in counts or max(counts) < 2:
        return ""
    groups = {top[i] for i in selected}
    group = groups.pop() if nested and len(groups) == 1 else ""
    other = dict.fromkeys(
        v for i, v in enumerate(top) if i not in selected and v and len(v) <= 24
    )
    return clean(
        f"Rows compare {len(names)} {group} options, individually and in combinations. "
        "Columns: " + " ".join([*names, *other])
    )


def anchor(kind, obj, lead, refs):
    if kind == "formula":
        prefix = lead or (refs[0]["text"] if refs else "")
        return clean(prefix + " " + describe(kind, obj, None, "", [])[:245])[:530]
    text = HEAD.sub(r"\3", obj.get("caption", "")).lstrip(" :|.—-")
    if kind == "table":
        headers = (
            comparison_columns(obj["grid"])
            or " ".join(
                dict.fromkeys(
                    v
                    for row in obj["grid"][:3]
                    for v in row
                    if re.search("[a-zA-Z]", v)
                )
            )[:158]
        )
        text += " " + headers
    return clean(" ".join([text, *obj.get("panelText", [])]))[:560]


def vector(db, text):
    digest = key(text)
    db.execute("INSERT OR IGNORE INTO vectors VALUES(?,?,NULL)", (digest, text))
    return digest


def links_for(refs, kind, label, page):
    out = []
    seen = set()
    for ref in sorted(
        refs[kind, label],
        key=lambda r: (r["rule"] != "explicit", abs(r["page"] - page)),
    ):
        mark = (ref["page"], tuple(ref["box"]))
        if mark not in seen:
            out.append(ref)
            seen.add(mark)
        if len(out) == 6:
            break
    return out


def recover_layout(db, entry, pdf, page, row, caps):
    """Replace a merged cross-caption crop only when distinct original boxes survive."""
    box = row["obj"]["box"]
    inside = [
        c
        for c in caps
        if c["kind"] == "figure"
        and overlap(c["box"], box) > 0.55
        and box[1] + 12 < c["box"][1] < box[3] - 16
        and c["source"] == "caption"
    ]
    if not inside:
        return []
    row["proof"]["state"] = "ambiguous"
    originals = []
    for payload in db.execute(
        "SELECT payload FROM evidence WHERE variant='layout' AND kind='figure' AND attachment=? AND page=?",
        (entry["attachment"], page),
    ):
        o = json.loads(payload[0])
        label = number("figure", o)
        if not label or box_overlap(o["box"], box) < 0.35:
            continue
        proof, cap = align("figure", o["box"], label, caps)
        if cap and proof["state"] == "aligned":
            originals.append((o, proof, cap))
    if len({x[2]["label"] for x in originals}) < 2 or not any(
        c["label"] == x[2]["label"] for c in inside for x in originals
    ):
        return []
    # All replacement crops are already in the sealed source under layout.
    new = []
    for o, proof, cap in originals:
        o["geometry"] = dict(proof, restoredLayout=True)
        add(
            db,
            "hybrid",
            entry,
            page,
            page,
            "figure " + cap["text"],
            o,
            "layout-recovered",
            pdf[page - 1],
        )
        nid = db.execute(
            "SELECT id FROM evidence WHERE variant='hybrid' AND attachment=? AND page=? AND payload=?",
            (entry["attachment"], page, json.dumps(o, ensure_ascii=False)),
        ).fetchone()
        if not nid:
            raise ValueError("Missing replacement crop")
        new.append(
            {
                "old": nid[0],
                "page": page,
                "kind": "figure",
                "obj": o,
                "label": cap["label"],
                "lead": "",
                "links": [],
                "cap": cap,
                "proof": o["geometry"],
                "updated": True,
            }
        )
    db.execute(
        "DELETE FROM words WHERE rowid=(SELECT rowid FROM evidence WHERE id=?)",
        (row["old"],),
    )
    db.execute("DELETE FROM focus WHERE id=?", (row["old"],))
    db.execute("DELETE FROM evidence WHERE id=?", (row["old"],))
    return new


def extend_panels(rows, pages):
    for r in rows:
        if r["kind"] != "figure" or r["proof"]["state"] != "unlocated" or r["label"]:
            continue
        box = r["obj"]["box"]
        # Narrow outer panels can fall outside the horizontal span of a centered caption.
        choices = []
        for a in rows:
            c = a.get("cap")
            if (
                not c
                or a["kind"] != "figure"
                or a["page"] != r["page"]
                or a["proof"]["side"] != "below"
            ):
                continue
            q = a["obj"]["box"]
            if (
                abs(q[3] - box[3]) > 14
                or abs(q[1] - box[1]) > 24
                or max(q[0] - box[2], box[0] - q[2]) > 40
            ):
                continue
            panels = region(pages[r["page"]], box, c["box"])
            if (
                panels
                or PANEL.match(r["obj"].get("caption", ""))
                or len(region(pages[r["page"]], [0, box[1], 9999, box[3]], c["box"]))
                >= 1
            ):
                choices.append(c)
        if len({c["label"] for c in choices}) == 1:
            c = choices[0]
            r.update(
                cap=c, proof={"state": "panel", "side": "below", "captionBox": c["box"]}
            )


def appendix_start(pages, pdf):
    """A page boundary must be legible in both layout and native PDF text."""
    starts = []
    for pg, entries in pages.items():
        for kind, text, box in entries:
            if kind != "section_header" or not re.fullmatch(
                r"appendix|supplementary (?:material|materials|information)", text, re.I
            ):
                continue
            # A mid-page transition cannot give a whole page one namespace.
            if any(b[1] < box[1] and k not in ("page_header", "page_footer")
                   for k, _, b in entries):
                continue
            if any(clean(line).casefold() == text.casefold()
                   for line in pdf[pg - 1].get_text().splitlines()):
                starts.append(pg)
    return starts[0] if len(starts) == 1 else None


def mark_numbering(rows, start):
    """Distinguish repeated addresses from competing claims to a physical caption."""
    if not start:
        return
    by_label = defaultdict(list)
    for r in rows:
        if r["kind"] in ("figure", "table") and r["label"]:
            by_label[r["kind"], r["label"]].append(r)
    claims = Counter(
        (r["page"], tuple(r["cap"]["box"])) for r in rows if r.get("cap")
    )
    pairs = {}
    for key, group in by_label.items():
        if len(group) != 2:
            continue
        main, appendix = sorted(group, key=lambda r: r["page"])
        if not main["page"] < start <= appendix["page"]:
            continue
        if not all(
            r["obj"].get("geometry", {}).get("state") == "aligned"
            and r.get("cap") and r["cap"]["source"] == "caption"
            and r["cap"]["label"] == r["label"]
            and claims[r["page"], tuple(r["cap"]["box"])] == 1
            and not re.search(r"\b(?:continued|cont['’]?d)\b", r["cap"]["text"], re.I)
            for r in group
        ):
            continue
        if main["cap"]["text"] != appendix["cap"]["text"]:
            pairs[key] = main, appendix
    # Require a real reset in the same series. A lone repetition can be a continuation.
    restarted = set()
    for (kind, label), pair in pairs.items():
        first = pairs.get((kind, "1"))
        if first and label.isdecimal() and int(label) > 1 and all(
            a["page"] <= b["page"] for a, b in zip(first, pair)
        ):
            restarted.add(kind)
    for (kind, _), pair in pairs.items():
        if kind not in restarted:
            continue
        for r, section in zip(pair, ("main", "appendix")):
            r["obj"]["geometry"]["numbering"] = {"section": section, "appendixPage": start}


def process(db, entry, doc, pdf):
    pages = defaultdict(list)
    for block in doc["texts"]:
        if len(block["prov"]) == 1:
            p = block["prov"][0]
            pages[p["page_no"]].append(
                (block["label"], clean(block["text"]), layout_box(doc, p))
            )
    # Document context for retrieval only. Keep it out of literal evidence,
    # the FTS index and objects that can be cited.
    heading = next(
        (s for kind, s, _ in pages[1] if kind in ("title", "section_header")), ""
    )
    if heading:
        db.execute(
            "INSERT INTO meta VALUES(?,?)",
            ("heading/" + entry["attachment"], heading[:120]),
        )
    refs, _ = paragraphs(doc)
    rows = []
    capmap = {}
    blocks = {}
    tables = defaultdict(list)
    native = {}
    for oid, pg, typ, payload, label, lead, links in db.execute(
        """SELECT e.id,e.page,e.kind,e.payload,f.label,f.lead,f.refs
            FROM evidence e JOIN focus f USING(id) WHERE e.attachment=? AND e.variant='hybrid'""",
        (entry["attachment"],),
    ).fetchall():
        obj = json.loads(payload)
        row = {
            "old": oid,
            "page": pg,
            "kind": typ,
            "obj": obj,
            "label": label,
            "lead": lead,
            "links": json.loads(links),
        }
        if typ in ("figure", "table"):
            if pg not in capmap:
                blocks[pg] = pdf[pg - 1].get_text("blocks", sort=True)
                capmap[pg] = captions(pages[pg], blocks[pg])
            if typ == "table":
                tables[pg].append(row)
            else:
                bind_caption(row, *align(typ, obj["box"], label, capmap[pg]))
                if cap := row["cap"]:
                    panels = region(pages[pg], obj["box"], cap["box"])
                    if panels:
                        obj["panelText"] = panels
                recovered = recover_layout(db, entry, pdf, pg, row, capmap[pg])
                if recovered:
                    rows.extend(recovered)
                    continue
        elif typ == "formula" and label:
            if pg not in native:
                native[pg] = pdf[pg - 1].get_text("words")
            formula_region(obj, label, native[pg], pdf[pg - 1])
        rows.append(row)
    # Supplemental text belongs to the search anchor only. The payload,
    # formula crop, references, FTS and original focus vector stay unchanged.
    by_page = defaultdict(list)
    for row in rows:
        by_page[row["page"]].append(row)
    for pg, objects in by_page.items():
        missing = [
            r for r in objects if r["kind"] == "formula" and not r["lead"] and not r["links"]
        ]
        if missing:
            if pg not in blocks:
                blocks[pg] = pdf[pg - 1].get_text("blocks", sort=True)
            hints = formula_context(objects, blocks[pg])
            for r in missing:
                r["lead"] = hints.get(r["old"], "")
    prior = Counter(r["label"] for rs in tables.values() for r in rs)
    for pg, rs in tables.items():
        align_tables(rs, capmap[pg])
        blocks[pg] = table_prose(blocks[pg], rs, capmap[pg])
    extend_panels(rows, pages)
    for rs, box in list(groups(rows)):
        a = rs[0]
        pg = a["page"]
        cap = a["cap"]
        obj = {
            "kind": "figure",
            "box": box,
            "parser": "grouped panels",
            "caption": cap["text"],
            "panelText": region(pages[pg], box, cap["box"]),
            "geometry": dict(
                a["proof"], state="grouped", children=[r["old"] for r in rs]
            ),
        }
        for r in rs:
            r["obj"]["geometry"]["state"] = "panel"
            r["label"] = None
            r["links"] = []
            r["updated"] = False
        # A composite gets a new identity and its own PDF crop.
        add(
            db,
            "hybrid",
            entry,
            pg,
            pg,
            "figure " + cap["text"],
            obj,
            len(rows),
            pdf[pg - 1],
        )
        # Resolve the new object by its exact payload, independent of the FTS row.
        oid = db.execute(
            "SELECT id FROM evidence WHERE attachment=? AND variant='hybrid' AND page=? AND payload=?",
            (entry["attachment"], pg, json.dumps(obj, ensure_ascii=False)),
        ).fetchone()
        if oid:
            rows.append(
                {
                    "old": oid[0],
                    "page": pg,
                    "kind": "figure",
                    "label": cap["label"],
                    "obj": obj,
                    "lead": "",
                    "links": [],
                    "updated": True,
                    "composite": True,
                }
            )
    mark_numbering(rows, appendix_start(pages, pdf))
    freq = Counter((r["kind"], r["label"]) for r in rows if r["label"])
    for r in rows:
        oid = r["old"]
        label = r["label"]
        obj = r["obj"]
        pg = r["page"]
        typ = r["kind"]
        if r.get("updated") or (typ == "table" and len(tables[pg]) > 1):
            # Rebuild from the corrected caption and the filtered page.
            body = (
                search_text(obj, blocks[pg])
                if typ == "table"
                else clean(" ".join([typ, obj["caption"], *obj.get("panelText", [])]))
            )
            rowid = db.execute(
                "SELECT rowid FROM evidence WHERE id=?", (oid,)
            ).fetchone()[0]
            new_id = (
                key(oid + "|caption|" + obj["caption"])[:32]
                if r.get("updated")
                else oid
            )
            db.execute(
                "UPDATE evidence SET id=?,body=?,digest=? WHERE id=?",
                (new_id, body, vector(db, body), oid),
            )
            db.execute("UPDATE words SET body=? WHERE rowid=?", (body, rowid))
            oid = new_id
        if r.get("updated") or (
            typ == "table" and label and prior[label] != freq[typ, label]
        ):
            r["links"] = (
                links_for(refs, typ, label, pg) if freq[typ, label] == 1 else []
            )
            db.execute("DELETE FROM focus WHERE id=?", (r["old"],))
            digest = vector(db, describe(typ, obj, label, r["lead"], r["links"]))
            db.execute(
                "INSERT INTO focus VALUES(?,?,?,?,?)",
                (oid, digest, label, json.dumps(r["links"]), r["lead"]),
            )
        elif obj.get("geometry", {}).get("state") == "panel":
            db.execute("UPDATE focus SET label=NULL,refs='[]' WHERE id=?", (oid,))
        if label and freq[typ, label] > 1 and "geometry" in obj:
            obj["geometry"]["duplicateLabel"] = True
        if "geometry" in obj or "bodyBox" in obj:
            db.execute(
                "UPDATE evidence SET payload=? WHERE id=?",
                (json.dumps(obj, ensure_ascii=False), oid),
            )
        desc = anchor(typ, obj, r["lead"], r["links"])
        if desc:
            db.execute(
                "INSERT INTO anchors(id,digest) VALUES(?,?)", (oid, vector(db, desc))
            )


def main():
    p = argparse.ArgumentParser()
    for name in ["manifest", "work", "source", "dest"]:
        p.add_argument(name, type=Path)
    arg = p.parse_args()
    entries = read_json(arg.manifest)
    if arg.dest.exists():
        raise FileExistsError("Use a new, private destination")
    src = sqlite3.connect(arg.source.resolve().as_uri() + "?mode=ro", uri=True)
    meta = dict(src.execute("SELECT key,value FROM meta"))
    if (
        meta.get("schema") != "2"
        or meta.get("ready") != "1"
        or meta.get("manifest") != key(json.dumps(entries, sort_keys=True))
    ):
        raise ValueError("Mismatched manifest or unsealed source")
    arg.dest.touch(exist_ok=False)
    with sqlite3.connect(arg.dest) as db:
        src.backup(db)
        src.close()
        db.execute("DELETE FROM meta WHERE key='ready'")
        db.commit()
        db.execute("CREATE TABLE anchors(id TEXT PRIMARY KEY,digest TEXT NOT NULL)")
        for entry in entries:
            srcfile = verify(entry)
            with pymupdf.open(srcfile) as pdf:
                process(
                    db,
                    entry,
                    read_json(arg.work / entry["sha256"] / "layout.json"),
                    pdf,
                )
            print("processed", entry["attachment"], flush=True)
        db.execute("INSERT INTO meta VALUES('grounding','1')")
        print(
            "pending",
            db.execute("SELECT count(*) FROM vectors WHERE vector IS NULL").fetchone()[
                0
            ],
        )


if __name__ == "__main__":
    main()
