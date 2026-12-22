# Using OpticSIM headless

This is the local code-first interface to the OpticSIM optical engine (CLI, JavaScript API, Studio UI, JSON-lines, and MCP).

## Design workflow

1. Read `guide` once (MCP: `owb_guide` or the `owb://guide` resources). Run `catalog` (or `schema`), then create/import and `describe` the design. Use returned component IDs and parameter names; do not infer identifiers from another prescription. `report` gives the first overview in one call: first-order data, per-field RMS, geometry problems, a best-focus check and suggestions (the suggestions are heuristics; the numbers are computed).
2. Check units, wavelengths, material data, apertures, source settings and the objective. Wavelengths use micrometres; geometry edits use the design's units; engine lengths use mm. `validate --physics` reports which dispersion data each glass resolved to (for example `BK7` → `N-BK7`).
3. Use `edit` to change a copy; `geometry` to check centre/edge thickness, air gaps and track. For NSC, the editing helpers keep object records and source text consistent. Save native `.optics.json`.
   To try stock parts, index a folder of vendor `.zmx` files with `library`, extract a part with `component` (read `audit.dropped`), and `insert`/`replace` it (try `flip:true` too), then refocus by optimising the gaps. Never substitute a glass: if a part's glass is missing, the vendor's AGF catalogue is needed.
4. Trace a baseline. For sequential systems trace every field (`fields:"all"`); for NSC check `rmsInPixels` before trusting a detector RMS.
5. Search with fixed sampling: `evaluate` for explicit candidates, `sweep` for one variable, `optimize` with finite bounds and a budget. Prefer `objective.fields:"all"`, `options.pupilSampling:"gaussian"` and `algorithm:"dls"` for sequential RMS objectives (damped least squares; `pattern` for NSC detector objectives), and geometry `constraints` for anything that changes radii or thicknesses. Use `curvature` instead of `radius` variables when a surface may need to pass through flat, and `starts` (multi-start) when the result might be a poor local optimum. Check whether the optimum rests on a bound or constraint before widening it.
6. Inspect throughput, lost rays, detector hits, constraint violations and `reason` as well as the objective. A smaller spot produced by clipping is infeasible by default; keep it that way unless a trade-off is intended and declared with `minThroughput`.
7. `verify` the best design (or pass `verify:true` to `optimize`): denser sampling, all fields, NSC seeds and detector resolution. Report the metric, sampling, constraints, `improvementConfirmed` and remaining limitations.
8. Before committing to a design, run `tolerance` with realistic manufacturing deviations and the compensators you will actually have (usually focus), and report the percentile values and the yield, with failures counted.
9. Export the best design and keep the baseline and the report. Continue a search with `report.resume.variables` on `report.bestDesign`. Label results as local optima.

For NSC Raman work, use `node bin/owb.mjs guide raman` or `owb_guide` with topic `raman`. Check `status.ramanAvailable` and `describe.ramanSetup` on the actual design. Use the `raman` operation with `summary:true` for agent runs. The ordinary trace excludes the sample.

## Efficient interfaces

- JavaScript: reuse one `Workbench`; `await wb.warmup()` early; `close()` in `finally`. Sequential batches (evaluate, sweep, verify, DLS) run on a pool of Python processes with identical results (~3× with four): half the cores and at most four by default, `new Workbench({pythonWorkers: n})` or CLI `--workers n` to change it; each worker costs ~200 MB and starts only when a batch needs it.
- Shell-driven agents: `node bin/owb.mjs daemon start`, then `--daemon` (or `OWB_DAEMON=1`) on every command: ~80 ms per call instead of ~1.3 s.
- `serve` (JSON-lines) and `mcp` keep the runtime warm; MCP returns `designId` handles. Export before stopping and release unused handles.
- Trace reports are compact by default; request `full:true` only for ray paths or detector arrays.
- NSC placement-only edits (finite XYZ moves) reuse the audited prepared scene; any other change is audited and prepared again automatically. Results state `preparation`.
- Failures carry `code`, `retryable` and `hint`. `ENGINE_CRASHED`/`TIMEOUT` are retryable (the runtime restarts on the next request); physics rejections are not. The engine never retries a failed calculation with a different physical model.

## Implementation boundaries

Public entrypoint: `headless/index.mjs`. CLI: `bin/owb.mjs`. Headless-only modules: `headless/` (`api`, `engine` (with `engine-options`, `python-runtime`, `scene-cache` and `compiled-worker`, the worker thread of the compiled tracer), `search` (the entry point; its code is in `search/`: `objective`, `measure`, `optimize`, `dls`, `multistart`, `scan`, `verify`), `geometry`, `schema`, `errors`, `summary`, `mcp`, `daemon`, `tolerance`, `perturb`, `glass`, `component`, `library`, `report`, `nsc-build`, `envelope`, `layout`, `studio/` (local server and dependency-free browser UI), `runtime.py`, `seq_merit.py`, `seq_transmission.py`). The agent guide is `AGENT_GUIDE.md` (served by `guide` and MCP; keep its `<!-- section: … -->` markers). Inherited physical models and import checks are in `lib/optics/` and `public/engine/`. `SOURCE_MANIFEST.json` records each inherited file as identical to v48, format-only (reformatted for readability with the same syntax tree as v48) or diverged with a reason in `divergences`. Every inherited file is pinned to its recorded hash: a change must be declared, `tests/provenance.test.mjs` fails otherwise and `npm run manifest` refuses to record it.

**Formatting.** Python is formatted with black (line length 100, `pyproject.toml`), JavaScript and TypeScript with Prettier 3 (`.prettierrc.json`); both are run from outside the package, which keeps no npm dependency. After a formatting pass, check that no meaning changed with `scripts/verify-format.py` and `scripts/verify-format.mjs` against the previous commit, then run `node scripts/update-manifest.mjs --format-only "<tools>"`. `engine/native/` (C++) and `public/engine/compiled/` are never formatted: the compiled tracer must match its source. The compiled engine diverges since 0.10.0; rebuild it with `scripts/build-compiled-engine.sh` (Emscripten 6.0.13 via `EMSDK_DIR`) after changing `engine/native/`.

When editing this package, preserve optical audits, units and material/coating semantics. Keep diagnostics off stdout in serve/MCP/daemon modes. Fast paths must reproduce the original calculation (`tests/parity.test.mjs`); physics changes need independent references (`tests/reference.test.mjs`). Do not edit generated result values to make a test pass or weaken a compatibility rejection to make a model trace.

MCP is local stdio, with in-memory designs and text exports. It reads files the agent names (vendor parts, libraries); it does not write user design files. Vendor-file extraction must keep auditing every record it does not carry over; never add a record to the dropped list unless it provably has no effect on geometric ray paths.
