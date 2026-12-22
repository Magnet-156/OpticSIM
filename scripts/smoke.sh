#!/usr/bin/env bash
# Small offline check of both optical modes, the live frame codec and file provenance.
set -euo pipefail
cd "$(dirname "$0")/../headless"
if [[ -z "${OWB_PYTHON:-}" && -x .venv/bin/python ]]; then
  export OWB_PYTHON="$PWD/.venv/bin/python"
fi
node --test --test-concurrency=2 \
  --test-name-pattern='encodeLiveFrame|inherited engine|singlet paraxial|sequential refraction|compiled detector RMS|fibre collectors|Gaussian-quadrature pupil' \
  tests/studio-live.test.mjs tests/reference.test.mjs tests/provenance.test.mjs tests/nsc-build.test.mjs
