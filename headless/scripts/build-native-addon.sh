#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
ENGINE_DIR="$ROOT_DIR/engine/native"
NATIVE_DIR="$ROOT_DIR/headless/native"

NODE_PREFIX="$(node -p 'process.config.variables.node_prefix')"
NODE_INC="$NODE_PREFIX/include/node"
if [ ! -f "$NODE_INC/node_api.h" ]; then
  echo "node_api.h not found at $NODE_INC" >&2
  exit 1
fi

EXTRA_FLAGS=()
if [ "$(uname -s)" = "Darwin" ]; then
  EXTRA_FLAGS+=(-undefined dynamic_lookup -framework Accelerate)
fi

clang++ -std=c++20 -O3 -mcpu=native -flto -ffp-contract=off -fPIC -shared -pthread \
  -DTRACE_SPATIAL -DBEAM_AGGREGATE_LEGS -DTRACE_POLARIZATION2 -DBEAM_DEFER_PLANES -DBEAM_PAIR \
  -I"$NODE_INC" -I"$ENGINE_DIR" -I"$NATIVE_DIR" \
  "$ENGINE_DIR/geometry.cpp" "$NATIVE_DIR/addon.cpp" \
  "${EXTRA_FLAGS[@]}" \
  -o "$NATIVE_DIR/owb_native.node"

echo "Built $NATIVE_DIR/owb_native.node"

PYTHON_BIN="${OWB_PYTHON:-python3}"
if [ -f "$SCRIPT_DIR/extract-optiland-glasses.py" ]; then
  "$PYTHON_BIN" "$SCRIPT_DIR/extract-optiland-glasses.py"
fi
