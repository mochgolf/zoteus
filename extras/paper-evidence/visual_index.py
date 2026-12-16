"""Build image vectors for a sealed pilot database. CPU only, with no changes to the input."""

import argparse
import hashlib
import sqlite3
from pathlib import Path

from vision_benchmark import encode


def main():
    p = argparse.ArgumentParser()
    p.add_argument("snapshot", type=Path)
    p.add_argument("model", type=Path)
    p.add_argument("output", type=Path)
    args = p.parse_args()
    db = sqlite3.connect(args.snapshot.resolve().as_uri() + "?mode=ro", uri=True)
    if db.execute("SELECT value FROM meta WHERE key='ready'").fetchone() != ("1",):
        raise ValueError("Snapshot must be sealed")
    rows = db.execute("""SELECT e.id, e.sha, c.png FROM evidence e
      JOIN crops c ON e.crop=c.id WHERE e.kind='figure' AND e.variant='hybrid'
      ORDER BY e.id""").fetchall()
    db.close()
    if not rows or args.output.exists():
        raise ValueError("No figures, or destination already present")
    features, _, _, seconds = encode(args.model, [x[2] for x in rows], ["figure"])
    with (args.model / "model.safetensors").open("rb") as f:
        fingerprint = hashlib.file_digest(f, "sha256").hexdigest()
    args.output.touch(exist_ok=False)
    with sqlite3.connect(args.output) as index:
        index.execute("CREATE TABLE pictures(id TEXT PRIMARY KEY,sha TEXT,vector BLOB)")
        index.executemany(
            "INSERT INTO pictures VALUES(?,?,?)",
            [
                (oid, sha, v.astype("<f4").tobytes())
                for (oid, sha, _), v in zip(rows, features, strict=True)
            ],
        )
        index.execute("CREATE TABLE model(fingerprint TEXT)")
        index.execute("INSERT INTO model VALUES(?)", (fingerprint,))
    print(len(rows), "figures", round(seconds, 2), "seconds")


if __name__ == "__main__":
    main()
