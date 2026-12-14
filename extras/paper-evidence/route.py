"""Select whole pages without query or relevance labels. Keep original page ordinals."""

from collections import defaultdict
import re
from pathlib import Path
import sys
import pymupdf
from layout import read_json, verify, write_json


def selections(doc):
    basic, flash = set(), set()
    figures, captions = defaultdict(list), defaultdict(list)
    for obj in doc["texts"]:
        for loc in obj["prov"]:
            page = loc["page_no"]
            if obj["label"] == "formula":
                basic.add(page)
            if obj["label"] == "caption" and re.match(
                r"^\s*Fig(?:ure)?[.\s0-9]", obj["text"], re.I
            ):
                captions[page].append(obj)
    for obj in doc["tables"]:
        # Small tables with multi-level headers can also be ambiguous.
        for loc in obj["prov"]:
            basic.add(loc["page_no"])
    for obj in doc["pictures"]:
        for loc in obj["prov"]:
            figures[loc["page_no"]].append(obj)
    for p in set(figures) | set(captions):
        objs = figures[p]
        if len(objs) != len(captions[p]) or any(not o.get("captions") for o in objs):
            flash.add(p)
        elif any(
            re.search(r"\([aAbB]\)|\b(?:left|top|bottom|right)\b", c["text"])
            for c in captions[p]
        ):
            flash.add(p)
    return {"basic": sorted(basic), "flash": sorted(flash)}


def route(entry, root):
    path = root / entry["sha256"]
    if (path / "plan.json").exists():
        return
    doc = read_json(path / "layout.json")
    jobs = []
    with pymupdf.open(verify(entry)) as pdf:
        for tier, pages in selections(doc).items():
            for i in range(0, len(pages), 4):
                batch = pages[i : i + 4]
                stem = f"{tier}-{i:04d}"
                with pymupdf.open() as subset:
                    for n in batch:
                        subset.insert_pdf(
                            pdf,
                            from_page=n - 1,
                            to_page=n - 1,
                            links=False,
                            annots=False,
                        )
                    subset.save(path / (stem + ".pdf"), garbage=1)
                jobs.append(dict(tier=tier, stem=stem, pages=batch))
    write_json(path / "plan.json", jobs)
    print(
        entry["attachment"], {t: len(p) for t, p in selections(doc).items()}, flush=True
    )


if __name__ == "__main__":
    for item in read_json(sys.argv[1]):
        route(item, Path(sys.argv[2]))
