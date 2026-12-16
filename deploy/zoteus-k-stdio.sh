#!/bin/sh
# Local, read-only stdio for the K evidence reader. Keep index management on the stock CLI.
set -eu
umask 077
PATH=/usr/bin:/bin
export PATH
USER=$(id -un)
HOME=$(getent passwd "$USER" | cut -d: -f6)
test -n "$HOME"
export HOME USER
stock=$(readlink -f "$HOME/.local/opt/zoteus")
app="$HOME/.local/opt/zoteus-1.26.2-k"
data="$HOME/.local/share/zoteus-evidence/pilot-24-k"
state="$HOME/.local/share/zoteus"
library="$HOME/Zotero"
case "${1-}" in
  "") test "$#" = 0 || exit 2 ;;
  index|-h|--help|-V|--version) app="$stock" ;;
  *) echo 'This installation uses local stdio. See zoteus --help for index commands.' >&2; exit 2 ;;
esac
cd "$app"
# Preloads are limited to stdio. A missing resource must not switch the reader or the model.
if [ "$#" = 0 ]; then
    for file in "$data/evidence.sqlite" "$data/pictures.sqlite" \
        "$app/models/rank/model_int8.onnx" "$app/models/vision/text.onnx" \
        "$app/env/bin/python" "$app/third_party/pdf-mcp/src/pdf_mcp/server.py"; do
        test -r "$file" || { echo 'K evidence installation is incomplete.' >&2; exit 5; }
    done
    test -x "$app/bridge" && test -x /usr/bin/bwrap || exit 5
    n=0
    until curl -q --noproxy '*' -fs --connect-timeout 1 --max-time 2 http://127.0.0.1:23119/api/ >/dev/null; do
        n=$((n+1))
        [ "$n" -lt 16 ] || { echo 'Zotero local API unavailable. Check systemctl --user status zotero.service' >&2; exit 1; }
        sleep 0.25
    done
    set -- --allow-child-process \
        --allow-fs-read="$data/evidence.sqlite" --allow-fs-read="$data/pictures.sqlite" \
        --import "$app/rerank-adapter.mjs" --import "$app/visual-adapter.mjs" \
        --import "$app/embeddings/qwen-cpu/profile.mjs" --import "$app/mcp-read-only.mjs" "$app/dist/index.js"
else
    set -- --import "$app/embeddings/qwen-cpu/profile.mjs" --import "$app/mcp-read-only.mjs" "$app/dist/index.js" "$@"
fi
set -- "$app/node/bin/node" --permission --allow-addons --allow-worker \
    --allow-fs-read="$app" --allow-fs-read="$stock" --allow-fs-read="$state" \
    --allow-fs-read="$library" --allow-fs-write="$state" "$@"
if [ "$app" != "$stock" ]; then
    set -- ZOTEUS_RERANK_MODEL="$app/models/rank" ZOTEUS_VISUAL_MODEL="$app/models/vision" \
        ZOTEUS_EVIDENCE_DB="$data/evidence.sqlite" ZOTEUS_VISUAL_INDEX="$data/pictures.sqlite" \
        ZOTEUS_PDF_BRIDGE="$app/bridge" "$@"
fi
exec env -i HOME="$HOME" USER="$USER" PATH="$app/node/bin:$PATH" LANG=C.UTF-8 \
    CUDA_VISIBLE_DEVICES= HIP_VISIBLE_DEVICES= ROCR_VISIBLE_DEVICES= NVIDIA_VISIBLE_DEVICES=void \
    OMP_NUM_THREADS=4 OPENBLAS_NUM_THREADS=1 HF_HUB_OFFLINE=1 \
    ZOTEUS_LOCAL=on ZOTERO_LOCAL_PORT=23119 ZOTERO_DATA_DIR="$library" \
    ZOTEUS_DATA_DIR="$state" ZOTEUS_READ_ONLY=true ZOTEUS_ALLOW_DELETE=false \
    ZOTEUS_UPDATE_CHECK=false ZOTEUS_OA_FETCH=false ZOTEUS_USAGE_LOG=false \
    ZOTEUS_LOG_LEVEL=warn ZOTEUS_INDEX_BACKEND=sqlite ZOTEUS_INDEX_FULLTEXT=true \
    ZOTEUS_INDEX_FULLTEXT_CONCURRENCY=1 ZOTEUS_INDEX_FULLTEXT_MAX_CHARS=0 \
    ZOTEUS_EMBEDDINGS=local ZOTEUS_EMBED_BATCH_SIZE=1 ZOTEUS_EMBEDDING_DTYPE=q8 \
    ZOTEUS_EMBEDDING_MODEL=onnx-community/Qwen3-Embedding-0.6B-ONNX \
    ZOTEUS_TRANSFORMERS_PATH="$app/embeddings/qwen-cpu" ZOTEUS_EMBEDDING_PREFIXES=e5 \
    "$@"
