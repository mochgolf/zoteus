"""Read-only four-arm figure retrieval benchmark. No server dependency or network.
Run in an isolated working directory containing a frozen private/vision.json and
private/text.jsonl. Images never leave the process. Store rankings without crops.
"""
import argparse
import io
import json
import sqlite3
import time
from pathlib import Path

import numpy as np
import torch
from PIL import Image
from transformers import AutoModel, AutoProcessor


def encode(model_dir, images, queries):
    if torch.version.cuda is not None or torch.cuda.is_available():
        raise RuntimeError("Use a CPU-only torch build")
    settings = {"local_files_only": True, "trust_remote_code": False}
    processor = AutoProcessor.from_pretrained(model_dir, **settings)
    model = AutoModel.from_pretrained(model_dir, **settings).float().eval().cpu()
    vectors, prompts, latency = [], [], []
    with torch.inference_mode():
        start = time.perf_counter()
        for i in range(0, len(images), 8):
            batch = [Image.open(io.BytesIO(x)).convert("RGB") for x in images[i:i + 8]]
            inputs = processor(images=batch, return_tensors="pt")
            output = model.get_image_features(**inputs).pooler_output
            vectors.append(torch.nn.functional.normalize(output, dim=-1).numpy())
        elapsed = time.perf_counter() - start
        for text in queries:
            start = time.perf_counter()
            inputs = processor(text=[text.lower()], padding="max_length", max_length=64,
                               truncation=True, return_tensors="pt")
            output = model.get_text_features(**inputs).pooler_output
            prompts.append(torch.nn.functional.normalize(output, dim=-1).numpy())
            latency.append((time.perf_counter() - start) * 1000)
    return np.vstack(vectors), np.vstack(prompts), latency, elapsed


def main():
    args = argparse.ArgumentParser()
    args.add_argument("snapshot", type=Path)
    args.add_argument("model", type=Path)
    args.add_argument("output", type=Path)
    opts = args.parse_args()
    db = sqlite3.connect(opts.snapshot.resolve().as_uri() + "?mode=ro", uri=True)
    corpus = db.execute("""SELECT e.id,e.attachment,e.page,f.label,v.vector,w.vector,c.png
        FROM evidence e LEFT JOIN focus f USING(id) LEFT JOIN vectors v ON v.digest=e.digest
        LEFT JOIN vectors w ON w.digest=f.digest LEFT JOIN crops c ON c.id=e.crop
        WHERE e.variant='hybrid' AND e.kind='figure' ORDER BY e.id""").fetchall()
    name = db.execute("SELECT value FROM meta WHERE key='embedder'").fetchone()[0]
    db.close()
    qs = json.loads(Path("private/vision.json").read_text())
    words = [json.loads(line) for line in Path("private/text.jsonl").read_text().splitlines()]
    assert [q[0] for q in qs] == [w[0] for w in words] and all(w[3] == name for w in words)
    assert all(row[4] and row[5] and row[6] for row in corpus)
    vectors, prompts, ms, indexing = encode(opts.model, [r[6] for r in corpus], [q[2] for q in qs])
    queries = np.array([w[2] for w in words], dtype=np.float32)
    def scores(col):
        return queries @ np.stack([np.frombuffer(row[col], dtype="<f4") for row in corpus]).T
    body = scores(4)
    enriched = np.maximum(body, scores(5))
    visual = prompts @ vectors.T
    def order(matrix):
        return np.argsort(-matrix, axis=1, kind="stable")
    def rrf(matrix):
        return 1.0 / (61 + np.argsort(order(matrix), axis=1))
    results = {"corpus": [r[:4] for r in corpus], "indexSeconds": indexing, "imageMs": ms,
               "textMs": [w[1] for w in words], "arms": {}}
    for arm, mat in zip("ABCD", (body, enriched, visual, rrf(enriched) + rrf(visual))):
        assert np.isfinite(mat).all()
        results["arms"][arm] = {"order": order(mat).tolist(), "max": mat.max(axis=1).tolist()}
    opts.output.write_text(json.dumps(results))


if __name__ == "__main__":
    main()
