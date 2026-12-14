"""Offline preprocessing. Input is an explicit allowlist, never an entire library."""

import argparse
import hashlib
import json
import os
import re
import time
from pathlib import Path


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def write_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".part")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    tmp.replace(path)


def verify(entry):
    src = Path(entry["copy"]).resolve(strict=True)
    if src.suffix.lower() != ".pdf" or not re.fullmatch(
        "[A-Z0-9]{8}", entry["attachment"]
    ):
        raise ValueError("Invalid attachment")
    with src.open("rb") as f:
        if hashlib.file_digest(f, "sha256").hexdigest() != entry["sha256"]:
            raise ValueError("Source hash changed")
    return src


def main():
    import docling_rs as rs

    parser = argparse.ArgumentParser()
    parser.add_argument("manifest", type=Path)
    parser.add_argument("dest", type=Path)
    args = parser.parse_args()
    converter = rs.DocumentConverter(
        artifacts_path=os.environ["DOCLING_RS_CACHE_DIR"],
        do_ocr=False,
        do_table_structure=True,
        do_formula_enrichment=False,
    )
    for entry in read_json(args.manifest):
        src = verify(entry)
        output = args.dest / entry["sha256"] / "layout.json"
        if output.exists():
            continue
        start = time.monotonic()
        converted = converter.convert(str(src))
        if str(converted.status).lower().split(".")[-1] != "success":
            raise RuntimeError(
                f"{entry['attachment']} {converted.status!s} {converted.errors!s}"
            )
        doc = converted.document.export_to_dict()
        if len(doc["pages"]) != entry["pages"]:
            raise ValueError("Page count differs from manifest")
        for key in ("pages", "pictures", "tables"):
            for item in doc[key].values() if key == "pages" else doc[key]:
                item.pop("image", None)
        write_json(output, doc)
        print(
            entry["attachment"],
            len(doc["pages"]),
            round(time.monotonic() - start, 2),
            flush=True,
        )
        del doc, converted


if __name__ == "__main__":
    main()
