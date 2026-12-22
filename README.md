# OpticSIM

**An open-source optical design, ray-tracing, and Raman spectroscopy simulator** — usable visually in a local browser interface (**Studio**), programmatically from the CLI and JavaScript API, or directly by AI coding agents over MCP.

![OpticSIM Studio showing a biconvex singlet layout and analysis panels](docs/studio.png)

## What you can do with OpticSIM

- **Design and analyze lens systems (Sequential mode)**
  Build lenses, mirrors, aspheres, toroidal/biconic elements, and ideal lenses. Compute spot diagrams, ray fans, wavefront error, Strehl ratio, diffraction MTF, surface-by-surface transmission, and paraxial solves (focal length, f-number, focus).
- **Trace full 3D assemblies (Non-Sequential / NSC mode)**
  Model realistic 3D layouts with multiple sources, lenses, blocks, prisms, spheres, cylinders, thin-film or value-defined coatings, detectors, optical fibre emitters and collectors, mechanical mounts, and collision/envelope checks.
- **Simulate Raman spectroscopy and collection**
  Run coupled forward and adjoint Monte Carlo Stokes transport in multi-layer scattering samples (tissue phantoms, silicon, diamond, or custom stacks). Inspect collection efficiency, depth-of-origin maps, elastic laser rejection, and glass Raman background from shared objectives and filters.
- **Optimize and tolerance automatically**
  Run damped least squares (DLS), Hooke–Jeeves pattern search, coordinate search, or multi-start optimization with geometry and throughput constraints. Evaluate manufacturing tolerances with sensitivity tables, inverse-sensitivity budgets, and Monte Carlo yield analysis with compensators.
- **Use it visually, in scripts, or with AI agents**
  Start the zero-dependency local web UI (`studio`), script design loops from Node.js or the CLI, keep a warm background daemon running for fast repeated calls, or connect an AI agent via the built-in MCP server.

---

## Quick start

### Requirements

- **Node.js 24.13+** (no `npm install` needed — the headless toolkit and Studio UI have zero npm dependencies)
- **Python 3.10+** with `numpy`, `scipy`, `pandas`, `matplotlib`, `pyyaml`, and `requests`
- **Optional (recommended on macOS / Apple Silicon):** Xcode Command Line Tools (`xcode-select --install`) to compile the native C++ acceleration add-on (required for Raman transport and much faster 3D ray tracing)

### 1. Set up the Python environment

```sh
git clone https://github.com/Magnet-156/OpticSIM.git
cd OpticSIM/headless

python3 -m venv .venv
.venv/bin/python -m pip install numpy scipy pandas matplotlib pyyaml requests
export OWB_PYTHON="$PWD/.venv/bin/python"
```

*(On Windows, use `.venv\Scripts\python.exe` for `OWB_PYTHON`.)*

Verify the CLI works:

```sh
node bin/owb.mjs help
```

### 2. Build the native C++ add-on *(recommended)*

On Apple Silicon macOS, build the local native add-on for multi-threaded C++ tracing and Raman spectroscopy:

```sh
bash scripts/build-native-addon.sh
```

Verify that the native add-on loaded:

```sh
node --input-type=module -e "import {getNativeAddon} from './headless/native-addon.mjs'; if (!getNativeAddon()) throw Error('Native addon unavailable'); console.log('Native addon ready!')"
```

> **Note:** Build the native binary locally on each machine — it is CPU-specific and excluded from Git. Set `OWB_DISABLE_NATIVE=1` at any time if you want to test the WebAssembly / Python fallback engines instead.

### 3. Open the visual Studio interface

```sh
node bin/owb.mjs studio
```

This starts a local server on `127.0.0.1` and prints a URL you can open in your browser. From Studio you can load built-in presets, edit lenses and 3D components, view live ray layouts and detector maps, run optimizations and tolerances, or add a Raman sample via **Raman → + Add sample**.

---

## Try it from the command line

Create a preset lens, check its physics, and trace it:

```sh
node bin/owb.mjs create --preset singlet --out singlet.optics.json
node bin/owb.mjs report singlet.optics.json
```

Run a non-sequential 3D ray trace:

```sh
node bin/owb.mjs create --preset nsc-singlet --out nsc.optics.json
node bin/owb.mjs trace nsc.optics.json --rays 10000 --seed 42
```

Run a Raman collection simulation *(requires the native C++ add-on)*:

```sh
node bin/owb.mjs raman examples/raman-focus.optics.json --rays 20000 --seed 42
```

Start the local **MCP server** for AI coding agents:

```sh
node bin/owb.mjs mcp
```

See [headless/examples/mcp-config.json](headless/examples/mcp-config.json) for a ready-to-edit client configuration.

---

## Raman spectroscopy walkthroughs

If you are designing a Raman optical setup, the [Raman Guide](headless/RAMAN.md) includes worked examples you can open directly in Studio or run from the CLI:

- [Using your own optical design](headless/RAMAN.md#use-your-own-design) — placing a sample, choosing excitation/collection paths, and saving reusable settings
- [Shared objective and dichroic collection](headless/RAMAN.md#shared-objective-and-dichroic)
- [785 nm edge-filter rejection and glass Raman background](headless/RAMAN.md#785-nm-edge-filter)
- [Comparing N-BK7 vs. fused silica objectives](headless/RAMAN.md#fused-silica-objective)

---

## Documentation map

| Document | What it covers |
| --- | --- |
| [headless/README.md](headless/README.md) | Complete CLI, JavaScript API, daemon, JSON-lines, and MCP reference |
| [headless/RAMAN.md](headless/RAMAN.md) | Raman transport physics, sample presets, glass background, and worked examples |
| [headless/AGENT_GUIDE.md](headless/AGENT_GUIDE.md) | Units, coordinate conventions, design workflows, and tips for AI agents |
| [headless/AGENTS.md](headless/AGENTS.md) | Engineering boundaries, formatting checks, and manifest rules for contributors |

### Repository layout

- `headless/` — Active simulator package (CLI, JS API, Studio UI, MCP server, Python/WASM/C++ engines, examples, and test suite)
- `scripts/smoke.sh` — Fast offline smoke test covering both optical modes and provenance checks
- `docs/` — Documentation assets

---

## Authorship and open-source development

OpticSIM (Optical Workbench) is an independent open-source optical simulator developed by **Magnet-156** in collaboration with AI models.

- **Independent implementation:** All ray-tracing workflows, headless tooling, Raman transport solvers, Studio UI, and bundled synthetic examples were authored independently for this project.
- **Format interoperability:** Support for standard optical prescription and catalogue formats (`.zmx`, `.agf`, `.zmf`, `.zar`) is implemented independently for file interoperability and carries no claim of numerical equivalence to any proprietary solver.
- **Open-source dependencies and fixtures:** Third-party open-source libraries (such as Optiland, SciPy, Pyodide, and nlohmann/json) and publicly licensed test fixtures are credited in [headless/third-party-notices.md](headless/third-party-notices.md) and [headless/tests/fixtures/PROVENANCE.md](headless/tests/fixtures/PROVENANCE.md).

---

## Testing and contributing

Run the quick smoke test from the repository root (with `OWB_PYTHON` set):

```sh
bash scripts/smoke.sh
```

Run the full test suite from `headless/`:

```sh
cd headless
npm test
```

*(Studio and daemon tests open local loopback sockets on `127.0.0.1`.)*

When opening a pull request:
- Start from a fresh branch off `main` in a local directory outside cloud-sync folders.
- Include the Git commit, backend (native / WASM / Python), seed, ray count, and optical settings for any performance or numerical comparison.
- Keep private optical designs and third-party vendor files outside this repository; use a small synthetic fixture to reproduce bugs.
- Follow [headless/AGENTS.md](headless/AGENTS.md) for reference verification and manifest updates.
