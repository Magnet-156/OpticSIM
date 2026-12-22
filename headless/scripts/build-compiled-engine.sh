#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
ENGINE_DIR="$(cd "$SCRIPT_DIR/../engine/native" && pwd)"
OUTPUT_DIR="${OUTPUT_DIR:-$SCRIPT_DIR/../public/engine/compiled}"
EMSDK_DIR="${EMSDK_DIR:-/tmp/optical-emsdk}"
source "$EMSDK_DIR/emsdk_env.sh" >/dev/null 2>&1
mkdir -p "$OUTPUT_DIR"
em++ -std=c++17 -O3 -flto -ffp-contract=off -msimd128 -fwasm-exceptions -pthread \
 -DTRACE_SPATIAL -DBEAM_AGGREGATE_LEGS -DTRACE_POLARIZATION2 -DBEAM_DEFER_PLANES -DBEAM_PAIR \
 -I"$ENGINE_DIR" \
 "$ENGINE_DIR/bridge.cpp" "$ENGINE_DIR/geometry.cpp" \
 --no-entry -sPTHREAD_POOL_SIZE=10 -sALLOW_MEMORY_GROWTH=1 -sMALLOC=mimalloc \
 -sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createOpticalModule -sENVIRONMENT=worker,node \
 -sINITIAL_MEMORY=536870912 -sSTACK_SIZE=5242880 -sDEFAULT_PTHREAD_STACK_SIZE=2097152 \
 -sEXPORTED_FUNCTIONS='["_malloc","_free","_ow_create","_ow_trace","_ow_update_placements","_ow_update_sources","_ow_set_active_threads","_ow_set_claim_chunk","_ow_destroy","_ow_error","_ow_metadata","_ow_metadata_size","_ow_buffer_count","_ow_buffer_data","_ow_buffer_length"]' \
 -sEXPORTED_RUNTIME_METHODS='["UTF8ToString","stringToUTF8","lengthBytesUTF8","HEAPF64"]' \
 -o "$OUTPUT_DIR/optical-compiled.mjs"

# Retain the DOP853 coefficient licence alongside every binary distribution.
cp "$ENGINE_DIR/SCIPY-LICENSE.txt" "$ENGINE_DIR/SCIPY-ATTRIBUTION.txt" "$OUTPUT_DIR/"
