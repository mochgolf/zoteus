#!/bin/sh
# Symlink this file next to env/ in a private staging directory on Linux.
set -eu
umask 077
stage=$(realpath "$(dirname "$0")")
worker=$(realpath "$(dirname "$(realpath "$0")")/../pdf_bridge.py")
src=$(realpath "$(dirname "$worker")/../../third_party/pdf-mcp/src")
test -x "$stage/env/bin/python"
exec /usr/bin/bwrap --die-with-parent --unshare-net --unshare-pid \
  --dev /dev --proc /proc --tmpfs /tmp --ro-bind /usr /usr \
  --symlink usr/lib /lib --symlink usr/lib64 /lib64 --symlink usr/bin /bin \
  --ro-bind /etc /etc --ro-bind "$stage/env" "$stage/env" \
  --ro-bind "$src" "$src" --ro-bind "$worker" "$worker" --chdir /tmp \
  env -i HOME=/tmp PATH=/usr/bin:/bin LANG=C.UTF-8 PDF_MCP_CUDA=0 \
  OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=1 "$stage/env/bin/python" -IB "$worker"
