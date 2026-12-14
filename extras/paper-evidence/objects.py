"""Translate the two offline parsers to top-left PDF points. No relevance labels."""

import re
import unicodedata
from collections import defaultdict
from bs4 import BeautifulSoup


def clean(text):
    text = unicodedata.normalize("NFKC", text or "")
    return " ".join(re.sub(r"[\x00-\x1f]", " ", text).split())


def grid(cells):
    result = {}
    for r, c, height, width, val in cells:
        if (
            r < 0
            or c < 0
            or height < 1
            or width < 1
            or r + height > 2048
            or c + width > 256
        ):
            raise ValueError("Unexpected table dimensions")
        for i in range(r, r + height):
            for j in range(c, c + width):
                result[i, j] = clean(val)
    rows = max((r for r, c in result), default=-1) + 1
    cols = max((c for r, c in result), default=-1) + 1
    return [[result.get((r, c), "") for c in range(cols)] for r in range(rows)]


def html_grid(text):
    soup = BeautifulSoup(text, "html.parser")
    occupied, cells = set(), []
    for r, row in enumerate(soup.find_all("tr")):
        col = 0
        for cell in row.find_all(["td", "th"]):
            while (r, col) in occupied:
                col += 1
            h, w = int(cell.get("rowspan", 1)), int(cell.get("colspan", 1))
            if h * w > 65536 or h > 2048 or w > 256 or min(h, w) <= 0:
                raise ValueError("Unexpected cell span")
            cells.append((r, col, h, w, cell.get_text().strip()))
            occupied.update(
                (x, y) for x in range(r, r + h) for y in range(col, col + w)
            )
            col += w
    return grid(cells)


def from_layout(doc):
    by_page = defaultdict(list)
    labels = {x["self_ref"]: x["text"] for x in doc["texts"]}
    for field, kind in [
        ("texts", "formula"),
        ("pictures", "figure"),
        ("tables", "table"),
    ]:
        for obj in doc[field]:
            if field == "texts" and obj["label"] != "formula":
                continue
            for ref in obj["prov"]:
                page = ref["page_no"]
                H = doc["pages"][str(page)]["size"]["height"]
                b = ref["bbox"]
                y, z = b["t"], b["b"]
                if b["coord_origin"] == "BOTTOMLEFT":
                    y, z = H - y, H - z
                element = dict(
                    kind=kind, box=[b["l"], y, b["r"], z], parser="docling.rs"
                )
                if kind == "formula":
                    element["raw"] = clean(obj.get("orig") or obj.get("text"))
                else:
                    element["caption"] = clean(
                        " ".join(labels.get(x["$ref"], "") for x in obj["captions"])
                    )
                if kind == "table":
                    element["grid"] = grid(
                        (
                            c["start_row_offset_idx"],
                            c["start_col_offset_idx"],
                            c["end_row_offset_idx"] - c["start_row_offset_idx"],
                            c["end_col_offset_idx"] - c["start_col_offset_idx"],
                            c["text"],
                        )
                        for c in obj["data"]["table_cells"]
                    )
                by_page[page].append(element)
    return by_page


def content(v):
    if isinstance(v, str):
        return v
    if isinstance(v, list):
        return "".join(content(x) for x in v)
    if isinstance(v, dict):
        return content(v.get("content", ""))
    return ""


def from_miner(page, w, h, tier):
    for block in page["blocks"]:
        label = block["type"]

        def box(obj):
            return [
                round(x * y, 3)
                for x, y in zip(obj.get("bbox") or block["bbox"], (w, h, w, h))
            ]

        if (
            tier == "basic"
            and label in ("equation", "equation_interline")
            and content(block)
        ):
            yield dict(
                kind="formula",
                box=box(block),
                parser="MinerU Basic",
                latex=content(block),
            )
        if (tier == "flash" and label in ("image", "chart")) or (
            tier == "basic" and label == "table"
        ):
            parts = block.get("content", [])
            cap = clean(
                " ".join(content(x) for x in parts if "caption" in x.get("type", ""))
            )
            for body in [x for x in parts if "body" in x.get("type", "")] or [block]:
                if label == "table":
                    cells = html_grid(content(body))
                    if cells:
                        yield dict(
                            kind="table",
                            box=box(body),
                            parser="MinerU Basic",
                            caption=cap,
                            grid=cells,
                        )
                else:
                    yield dict(
                        kind="figure", box=box(body), parser="MinerU Flash", caption=cap
                    )


def overlap(a, b):
    def area(q):
        return max(0, q[2] - q[0]) * max(0, q[3] - q[1])

    inter = area([max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])])
    return inter / max(0.001, min(area(a), area(b)))


def combine(layout, upgrades):
    """Prefer explicit math, complete captioned crops and grids with more populated cells."""
    result = list(layout)
    for new in upgrades:
        matches = [
            o
            for o in result
            if o["kind"] == new["kind"]
            and o["parser"] == "docling.rs"
            and overlap(o["box"], new["box"]) >= 0.55
        ]
        if not matches:
            result.append(new)
            continue
        old = max(matches, key=lambda x: overlap(x["box"], new["box"]))
        if new["kind"] == "table":

            def populated(x):
                return sum(bool(s) for r in x["grid"] for s in r)

            if populated(new) <= populated(old):
                continue
            new = dict(new, caption=old.get("caption") or new["caption"])
        elif new["kind"] == "figure":
            if not new["caption"]:
                continue
            # Do not exchange a single captioned whole figure for a sub-panel.
            if len(matches) == 1 and old.get("caption"):
                a, b = old["box"], new["box"]
                if (b[2] - b[0]) * (b[3] - b[1]) < 0.8 * (a[2] - a[0]) * (a[3] - a[1]):
                    continue
        else:
            new = dict(new, raw=old.get("raw", ""))
        for x in matches if new["kind"] == "figure" else [old]:
            result.remove(x)
        result.append(new)
    return result


def search_text(obj, blocks):
    """Use the native plot labels, the caption, and spatially adjacent explanations."""
    x0, y0, x1, y1 = obj["box"]
    nearby, inside = [], []
    for left, t, right, b, text, *_ in blocks:
        if min(right, x1) <= max(left, x0):
            continue
        text = clean(text)
        if not text:
            continue
        if y0 <= (b + t) / 2 <= y1:
            inside.append(text)
        else:
            dist = max(t - y1, y0 - b, 0)
            if dist < 130 and len(text) > 15 and text != obj.get("caption"):
                nearby.append((dist, text[-240:] if b <= y0 else text[:240]))
    context = " ".join(s for _, s in sorted(nearby)[:2])
    latex = obj.get("latex", "")
    compact = re.sub(r"(?<=\d)\s+(?=[\d.])|(?<=\.)\s+(?=\d)", "", latex)
    compact = clean(
        re.sub(
            r"[{}_^&\\]|\b(?:left|right|mathcal|mathbf|mathrm|boldsymbol|begin|end|matrix|operatorname)\b",
            " ",
            compact,
        )
    )
    rows = " ".join(" | ".join(r) for r in obj.get("grid", []))
    terms = [
        obj["kind"],
        obj.get("caption", ""),
        compact[:550],
        obj.get("raw", "")[:270],
        rows[:1500],
        " ".join(inside)[:240] if not rows else "",
        context,
    ]
    return clean(" ".join(dict.fromkeys(terms)))
