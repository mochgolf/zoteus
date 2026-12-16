"""Export the local SigLIP text tower for the optional Node CPU adapter."""

import hashlib
import json
import sys
from pathlib import Path

import torch
from transformers import AutoModel, AutoProcessor


class Tower(torch.nn.Module):
    def __init__(self, model):
        super().__init__()
        self.model = model.text_model

    def forward(self, input_ids):
        pooled = self.model(input_ids=input_ids).pooler_output
        return torch.nn.functional.normalize(pooled, dim=-1)


def main(model, out):
    if torch.version.cuda is not None or torch.cuda.is_available():
        raise RuntimeError("CPU-only build required")
    flags = {"local_files_only": True, "trust_remote_code": False}
    full = AutoModel.from_pretrained(model, **flags).float().eval().cpu()
    proc = AutoProcessor.from_pretrained(model, **flags)
    assert proc.tokenizer.pad_token_id == 0
    prompts = [
        "red bar next to a green line.",
        "蓝色曲线与虚线",
        "two-column scatterplot",
    ]
    inputs = proc(
        text=prompts,
        padding="max_length",
        max_length=64,
        truncation=True,
        return_tensors="pt",
    )
    x = inputs.input_ids
    tower = Tower(full).eval()
    with torch.no_grad():
        expected = torch.nn.functional.normalize(
            full.get_text_features(**inputs).pooler_output, dim=-1
        )
        torch.testing.assert_close(tower(x), expected)
        if (out / "text.onnx").exists():
            raise FileExistsError("Destination exists")
        torch.onnx.export(
            tower,
            (x[:1],),
            str(out / "text.onnx"),
            input_names=["input_ids"],
            output_names=["features"],
            opset_version=18,
            dynamo=False,
        )
    with (model / "model.safetensors").open("rb") as f:
        sha = hashlib.file_digest(f, "sha256").hexdigest()
    (out / "check.json").write_text(
        json.dumps(
            {
                "fingerprint": sha,
                "prompts": prompts,
                "ids": x.tolist(),
                "features": expected.tolist(),
            }
        )
    )


if __name__ == "__main__":
    main(Path(sys.argv[1]), Path(sys.argv[2]))
