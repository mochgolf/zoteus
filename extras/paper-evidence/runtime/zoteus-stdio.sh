#!/bin/sh
# Two local clients share this read-only stdio profile and the same private index.
set -eu
umask 077
: "${HOME:?HOME is required}"
PATH=/usr/bin:/bin
export HOME PATH
app=$(readlink -f "$HOME/.local/opt/zoteus")
stock="$app"
evidence="$HOME/.local/share/zoteus-evidence/pilot-24-p0/evidence.sqlite"
if [ "$#" = 0 ] && [ -r "$evidence" ] && [ -r "$HOME/.local/opt/zoteus-1.26.2-p0/dist/index.js" ]; then
    app="$HOME/.local/opt/zoteus-1.26.2-p0"
    export_evidence="$evidence"
else
    export_evidence=""
fi
state="$HOME/.local/share/zoteus"
library="$HOME/Zotero"
cd "$app"
case "${1-}" in
  ""|index|-h|--help|-V|--version) ;;
  *) echo 'This installation uses local stdio. See zoteus --help for index commands.' >&2; exit 2 ;;
esac
# The login service and the first client can start at the same time.
if [ "$#" = 0 ]; then
    n=0
    until curl -q --noproxy '*' -fs --connect-timeout 1 --max-time 2 http://127.0.0.1:23119/api/ >/dev/null; do
        n=$((n+1))
        [ "$n" -lt 16 ] || { echo 'Zotero local API unavailable. Check systemctl --user status zotero.service' >&2; exit 1; }
        sleep 0.25
    done
fi
exec env -i HOME="$HOME" USER="${USER:-$(id -un)}" PATH="$app/node/bin:$PATH" LANG=C.UTF-8 \
    CUDA_VISIBLE_DEVICES= HIP_VISIBLE_DEVICES= ROCR_VISIBLE_DEVICES= NVIDIA_VISIBLE_DEVICES=void \
    OMP_NUM_THREADS=4 OPENBLAS_NUM_THREADS=1 HF_HUB_OFFLINE=1 \
    ZOTEUS_EVIDENCE_DB="$export_evidence" ZOTEUS_LOCAL=on ZOTERO_LOCAL_PORT=23119 ZOTERO_DATA_DIR="$library" \
    ZOTEUS_DATA_DIR="$state" ZOTEUS_READ_ONLY=true ZOTEUS_ALLOW_DELETE=false \
    ZOTEUS_UPDATE_CHECK=false ZOTEUS_OA_FETCH=false ZOTEUS_USAGE_LOG=false \
    ZOTEUS_LOG_LEVEL=warn ZOTEUS_INDEX_BACKEND=sqlite ZOTEUS_INDEX_FULLTEXT=true \
    ZOTEUS_INDEX_FULLTEXT_CONCURRENCY=1 ZOTEUS_INDEX_FULLTEXT_MAX_CHARS=0 \
    ZOTEUS_EMBEDDINGS=local ZOTEUS_EMBED_BATCH_SIZE=1 ZOTEUS_EMBEDDING_DTYPE=q8 \
    ZOTEUS_EMBEDDING_MODEL=onnx-community/Qwen3-Embedding-0.6B-ONNX \
    ZOTEUS_TRANSFORMERS_PATH="$app/embeddings/qwen-cpu" ZOTEUS_EMBEDDING_PREFIXES=e5 \
    "$app/node/bin/node" --permission --allow-addons --allow-worker \
    --allow-fs-read="$app" --allow-fs-read="$stock" --allow-fs-read="$evidence" --allow-fs-read="$state" --allow-fs-read="$library" --allow-fs-write="$state" \
    --import "$app/embeddings/qwen-cpu/profile.mjs" --import "$app/mcp-read-only.mjs" "$app/dist/index.js" "$@"
