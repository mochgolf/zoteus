"""Offline MinerU worker. Jobs are statically partitioned and individually resumable."""

from pathlib import Path
import argparse
import time
from layout import read_json, write_json


def main():
    from mineru.parser import parse

    p = argparse.ArgumentParser()
    p.add_argument("manifest")
    p.add_argument("root", type=Path)
    p.add_argument("tier", choices=["basic", "flash"])
    p.add_argument("shard", nargs="?", type=int, default=0)
    p.add_argument("count", nargs="?", type=int, default=1)
    args = p.parse_args()
    assert 0 <= args.shard < args.count
    idx = 0
    for item in read_json(args.manifest):
        directory = args.root / item["sha256"]
        for job in read_json(directory / "plan.json"):
            if job["tier"] != args.tier:
                continue
            idx += 1
            target = directory / (job["stem"] + ".json")
            if (idx - 1) % args.count != args.shard or target.exists():
                continue
            start = time.monotonic()
            pdf = target.with_suffix(".pdf")
            result = parse(
                pdf,
                tier=args.tier,
                ocr_mode="txt",
                image_analysis=True,
                page_range="all",
            )
            data = result.to_dict()
            if (
                len(data["pages"]) != len(job["pages"])
                or data["extensions"]["mineru"]["tier"] != args.tier
            ):
                raise ValueError(f"Unexpected output for {job['stem']}")
            write_json(target, data)
            print(
                "DONE",
                item["attachment"],
                job["stem"],
                job["pages"],
                round(time.monotonic() - start, 2),
                flush=True,
            )
            del result, data


if __name__ == "__main__":
    main()
