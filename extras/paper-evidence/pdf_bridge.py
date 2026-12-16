"""One offline call. The parent sends a bounded JSON line then the verified bytes."""

import hashlib
import json
import math
import os
import re
import sys
import tempfile
from pathlib import Path

MAX = 20 * 1024 * 1024


def gap(reason, **extra):
    return dict(state="gap", reason=reason, **extra)


def valid(box):
    return (
        isinstance(box, list)
        and len(box) == 4
        and all(isinstance(n, (float, int)) and math.isfinite(n) for n in box)
        and box[2] > box[0]
        and box[3] > box[1]
    )


def coverage(a, b):
    x, y, u, v = a
    return (
        max(0, min(b[2], u) - max(b[0], x))
        * max(0, min(b[3], v) - max(b[1], y))
        / ((u - x) * (v - y))
    )


def calibrate(chart):
    """Only resolve unambiguous linear axes with matching signed ticks and keys."""
    card = chart.get("verification_card") or {}
    if chart.get("y_axis_right") or chart.get("diagnostics", {}).get("dual_axis"):
        return "dual_axis"
    for key in ("x_axis", "y_axis"):
        axis = chart.get(key) or {}
        check = card.get(key) or {}
        ticks = check.get("ticks", [])
        if (
            axis.get("scale") != "linear"
            or axis.get("r2", 0) < 0.995
            or check.get("scale") != "linear"
            or len(ticks) < 3
            or not axis.get("range")
            or axis["range"] != check.get("range")
        ):
            return "uncertain_axis"
        try:
            values = [float(t["raw"].replace("−", "-")) for t in ticks]
        except (ValueError, KeyError, AttributeError):
            return "uncertain_sign"
        if (
            any(not math.isfinite(v) or v != t["value"] for v, t in zip(values, ticks))
            or len(set(values)) != len(values)
            or values not in [sorted(values), sorted(values, reverse=True)]
        ):
            return "uncertain_ticks"
    series = chart.get("series") or []
    legend = card.get("series") or []
    if (
        not series
        or len(series) != len(legend)
        or len({s.get("label") for s in series}) != len(series)
    ):
        return "ambiguous_legend"
    for line, key in zip(series, legend):
        if (
            not line.get("label")
            or key.get("label") != line["label"]
            or line.get("axis") != "left"
            or any(key.get(k) != line["style"].get(k) for k in ("dash", "color"))
        ):
            return "ambiguous_legend"
        if (
            line["kind"] != "curve"
            or line.get("multivalued")
            or line.get("n_extrema_dropped")
            or not line.get("points")
            or any(
                len(p) != 2 or not all(map(math.isfinite, p)) for p in line["points"]
            )
        ):
            return "unsupported_series"
    return None


def attribute(raw, target, rect):
    status = raw.get("status", "error")
    if status != "ok":
        return gap(status, upstream=status)
    # Both systems expose top-left PDF points. Remove the upstream renderer's
    # margin and page offset. Never infer a scale from a crop's pixel size.
    if (
        not valid(rect)
        or raw.get("page") != target["page"]
        or not valid(target.get("box"))
    ):
        return gap("invalid_coordinates")
    x, y, u, v = rect
    parent = target["box"]
    parts = target.get("parts", [])
    panel = target.get("panel")
    selected = [p["box"] for p in parts if p["name"] == panel]
    if panel and len(selected) != 1:
        return gap("unknown_panel")
    wanted = selected[0] if panel else parent
    rivals = target.get("neighbors", []) + [
        p["box"] for p in parts if panel and p["name"] != panel
    ]
    if any(not valid(b) for b in [wanted, *rivals]) or coverage(wanted, parent) < 0.99:
        return gap("invalid_coordinates")
    matches = []
    comparisons = []
    for chart in raw.get("charts", []):
        r = chart.get("region_bbox")
        if not valid(r):
            return gap("invalid_coordinates")
        b = [max(0, r[0] - x), max(0, r[1] - y), min(u, r[2]) - x, min(v, r[3]) - y]
        if not valid(b):
            return gap("invalid_coordinates")
        recall = coverage(wanted, b)
        precision = coverage(b, wanted)
        rival = max((max(coverage(o, b), coverage(b, o)) for o in rivals), default=0)
        comparisons.append(
            dict(
                box=b,
                target=round(recall, 4),
                purity=round(precision, 4),
                rival=round(rival, 4),
            )
        )
        if recall >= 0.60 and precision >= 0.55 and rival < 0.20:
            matches.append(chart)
    if len(matches) != 1:
        return gap(
            "ambiguous_region" if matches else "wrong_region",
            upstream=status,
            regions=comparisons,
        )
    if parts and not panel:
        return gap("choose_panel", regions=comparisons)
    c = matches[0]
    problem = calibrate(c)
    if problem:
        return gap(problem, upstream=status, regions=comparisons)
    # Tick calibration alone cannot certify the units or scientific meaning.
    return dict(
        state="candidate",
        citable=False,
        origin="digitized_vector_geometry",
        review="Check axis labels, units, signs and legend on the original. These are estimates, not author data.",
        upstream=status,
        regions=comparisons,
        chartId=c["chart_id"],
        x=c["x_axis"],
        y=c["y_axis"],
        card=c["verification_card"],
        series=c["series"],
    )


def call(req, path):
    from pdf_mcp.server import pdf_info, pdf_read_pages, pdf_search, pdf_extract_chart

    op = req["op"]
    if op == "info":
        r = pdf_info(path, detail=True)
        if "error" in r:
            return gap("info_failed")
        return dict(
            state="source_verified",
            pages=r["page_count"],
            coverage=r.get("text_coverage", {}).get("summary"),
            toc=r["toc"][:12],
            omitted=max(0, r["toc_entry_count"] - 12),
        )
    if op == "search":
        r = pdf_search(
            path,
            req["query"],
            mode="keyword",
            max_results=5,
            excerpt_style="window",
            window_tokens=260,
        )
        if "error" in r:
            return gap("search_failed")
        matches = [
            {k: m.get(k) for k in ("page", "excerpt", "position", "source")}
            for m in r["matches"]
        ]
        return dict(
            state="candidate" if matches else "gap",
            reason=None if matches else "no_recall",
            matches=matches,
            coverage=r.get("text_coverage"),
            searched=r.get("searched_pages"),
            windowed=True,
            hidden=r.get("hidden_text_detected"),
            omitted=max(0, r["total_matches"] - len(matches)),
        )
    if op == "pages":
        pages = list(dict.fromkeys(req["pages"]))
        if not 1 <= len(pages) <= 4 or any(
            type(n) != int or not 1 <= n <= 100000 for n in pages
        ):
            return gap("invalid_pages")
        r = pdf_read_pages(path, ",".join(map(str, pages)))
        if "error" in r:
            return gap("pages_unavailable")
        out = []
        for p in r["pages"]:
            if p["page"] not in pages:
                return gap("wrong_page")
            s = p.get("text") or ""
            out.append(
                dict(
                    page=p["page"],
                    text=s[:4800],
                    truncated=len(s) > 4800,
                    imagesOmitted=p.get("image_count"),
                    hidden=p.get("hidden_text", False),
                )
            )
        missing = sorted(set(pages) - {p["page"] for p in out if p["text"].strip()})
        return dict(
            state="gap" if missing else "source_verified",
            pages=out,
            missing=missing,
            reason="no_extracted_text" if missing else None,
        )
    if op == "chart":
        from pypdf import PdfReader

        page = req["target"]["page"]
        source = PdfReader(path).pages[page - 1]
        if (
            int(source.get("/Rotate", 0)) % 360
            or float(source.get("/UserUnit", 1)) != 1
        ):
            return gap("unsupported_page_transform")
        r = pdf_read_pages(path, str(page))
        if (
            "error" in r
            or len(r.get("pages", [])) != 1
            or r["pages"][0]["page"] != page
        ):
            return gap("pages_unavailable")
        rect = r["pages"][0]["page_rect"]
        if (
            not valid(rect)
            or abs(float(source.cropbox.width) - (rect[2] - rect[0])) > 1
            or abs(float(source.cropbox.height) - (rect[3] - rect[1])) > 1
        ):
            return gap("unsupported_page_transform")
        raw = pdf_extract_chart(path, page=page, max_points=128)[0]
        return attribute(raw, req["target"], r["pages"][0]["page_rect"])
    return gap("unsupported")


def main():
    inp = sys.stdin.buffer
    req = json.loads(inp.readline(65536))
    data = inp.read(MAX + 1)
    if (
        not re.fullmatch("[A-Z0-9]{8}", req["attachment"])
        or len(data) > MAX
        or hashlib.sha256(data).hexdigest() != req["sha256"]
    ):
        return gap("unverified_bytes")
    os.environ.update(
        PDF_MCP_CUDA="0",
        PDF_MCP_UPDATE_CHECK="0",
        CUDA_VISIBLE_DEVICES="",
        HF_HUB_OFFLINE="1",
        NVIDIA_VISIBLE_DEVICES="void",
    )
    sys.path.insert(
        0, str(Path(__file__).resolve().parents[2] / "third_party/pdf-mcp/src")
    )
    with tempfile.TemporaryDirectory() as tmp:
        os.environ["PDF_MCP_CACHE_DIR"] = str(Path(tmp) / "cache")
        file = Path(tmp) / "source.pdf"
        file.write_bytes(data)
        file.chmod(0o400)
        return {
            **call(req, str(file)),
            "sha256": req["sha256"],
            "attachmentKey": req["attachment"],
        }


if __name__ == "__main__":
    try:
        print(json.dumps(main(), allow_nan=False, ensure_ascii=False))
    except Exception:
        print(json.dumps(gap("bridge_failed")))
