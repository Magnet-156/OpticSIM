# OpticSIM — Headless Toolkit

A code-first optical design toolkit for AI agents and scripts. Create or import a prescription, inspect it, edit components, trace rays, evaluate candidates, sweep parameters, run bounded optimisation and verify results without opening a browser.

Engine, model and runtime source hashes are tracked in `SOURCE_MANIFEST.json` and checked by `tests/provenance.test.mjs`; headless interfaces live in `headless/`, `bin/`, `bench/`, `scripts/` and `tests/`.

## Start

Use Node.js **24.13 or newer** and Python **3.10 or newer** with the scientific packages below. There are no npm dependencies. The supplied Optiland 0.6.2 wheel, NSC overlay and compiled WebAssembly engine are loaded locally; first use extracts the supplied Python modules into a cache. The toolkit does not download dependencies at runtime.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install numpy scipy pandas matplotlib pyyaml requests
export OWB_PYTHON="$PWD/.venv/bin/python"
node bin/owb.mjs help
npm test
```

On Windows, use `.venv\Scripts\python.exe` and set `$env:OWB_PYTHON`. `--python PATH` overrides `OWB_PYTHON` per CLI invocation. The checked environment used Python 3.13.9, NumPy 2.3.5, SciPy 1.16.3, pandas 2.3.3, matplotlib 3.10.6, PyYAML 6.0.3, requests 2.32.5 and Node 24.13.0 on an Apple M4 (10 cores).

## The design loop

```sh
node bin/owb.mjs guide                                        # agent guide (or: guide workflow|components|nsc|objectives|pitfalls|errors)
node bin/owb.mjs create --preset singlet --out singlet.optics.json
node bin/owb.mjs report singlet.optics.json                   # first-order data, per-field RMS, geometry, focus check, suggestions
node bin/owb.mjs describe singlet.optics.json                 # ids, units, editable parameters
node bin/owb.mjs validate singlet.optics.json --physics       # engine audit, material data sources
node bin/owb.mjs trace singlet.optics.json --rings 8 --fields all
node bin/owb.mjs geometry examples/achromat-pair.optics.json  # centre/edge thickness, gaps, track
node bin/owb.mjs optimize examples/achromat-pair.optics.json --spec examples/optimize-achromat.json --out result.json
node examples/save-best.mjs result.json best.optics.json
node bin/owb.mjs verify best.optics.json --spec examples/optimize-achromat.json
```

`node examples/agent-loop.mjs` runs the whole loop from JavaScript on a three-field F/2.4 achromat pair: audit, geometry check, multi-field baseline, constrained pattern search with Gaussian pupil sampling, verification, resume, and saved files under `results/`. `node examples/design-loop.mjs` is the original single-field singlet example (now with verification).

For a non-sequential system:

```sh
node bin/owb.mjs create --preset nsc-singlet --out nsc.optics.json
node bin/owb.mjs trace nsc.optics.json --rays 10000 --seed 42
node bin/owb.mjs layout nsc.optics.json --out nsc.svg               # picture: parts and traced rays
node bin/owb.mjs optimize nsc.optics.json --spec examples/optimize-nsc-detector.json --out nsc-result.json
```

NSC systems are built with `edit`:
- objects with every field and face coatings in one edit (parameters by index or name);
- fibre bundles (`{target:"fiber"}`: the engine's fibre emitters and collectors);
- catalogue parts placed as lens objects (`{target:"component"}`);
- mounts (`{target:"mount"}`, or `mount` on a component): a mechanical tube around a part's axis whose bore caps the lens apertures;
- coatings defined by value (`{target:"coating"}`: constant reflectance and transmittance).

`inspect` adds the layout `envelope` and `boxOverlaps` (possible collisions, mounts included). Searches take `constraints.maxEnvelope` and `noNewOverlaps`. `export --format placements` writes a CSV of global positions for CAD. The `nsc` guide topic lists the inputs and the engine's limits.

Presets: `singlet`, `doublet`, `mirror` (an f/5 **paraboloid**, conic −1), `nsc-singlet`, `raman-probe`, `raman-focus`, `raman-dichroic`, `raman-edge`, `raman-silica`, `empty` (an NSC world anchor). `catalog` lists object types, parameter indices and units; `schema` returns JSON Schemas for every request.

## Raman spectroscopy

Build the native add-on with `bash scripts/build-native-addon.sh`. In any supported NSC design, use **Raman → + Add sample**, select the pump and receiver, and run. **Save settings** downloads a JSON request for the CLI, MCP and JavaScript. See [Use your own design](RAMAN.md#use-your-own-design) and the [agent workflow](AGENT_GUIDE.md#raman-on-your-own-design).

```sh
node bin/owb.mjs status
node bin/owb.mjs guide raman
node bin/owb.mjs describe design.optics.json
node bin/owb.mjs raman design.optics.json --spec raman-settings.json
```

For worked examples, see the [shared objective and fibre](RAMAN.md#shared-objective-and-dichroic), [edge filter and glass background](RAMAN.md#785-nm-edge-filter) and [fused silica objective](RAMAN.md#fused-silica-objective).

## Operations

| Operation | Purpose |
|---|---|
| `catalog`, `schema`, `status` | Components and units; JSON Schemas of all requests; engine state and counters |
| `create`, `import`, `export` | Presets, native JSON / text ZMX in, native JSON / supported ZMX out; NSC placements table (CSV) for CAD |
| `describe`, `edit` | Stable IDs and parameters; atomic edits on a copy |
| `validate`, `inspect` | Structure check; `physics:true` / `inspect` runs the engine audit (sequential audits also report which dispersion data each glass resolved to) |
| `trace` | Compact metrics (`full:true` for ray paths and detector arrays). Sequential summaries accept `fields:"all"` and `pupilSampling` |
| `raman` | NSC volume-generated Stokes lines, elastic return, depth profiles and sampling maps from forward and adjoint Monte Carlo |
| `geometry` | Sequential centre/edge thicknesses, air gaps, total track; optional constraint check |
| `material` | Refractive index at design or given wavelengths, with the resolved data source |
| `diffraction` | The existing restricted scalar diffraction calculation |
| `layout` | SVG picture of the parts (NSC engine outlines or sequential surface profiles) and traced rays, on a plane and window you choose |
| `evaluate` | Score explicit candidates (variable points or edit lists) in one request |
| `sweep`, `optimize` | One-variable sweep; bounded coordinate, Hooke–Jeeves pattern or damped least-squares search, optional multi-start |
| `verify` | Re-measure a design at denser sampling (see below) |
| `tolerance` | Sensitivity (±delta per tolerance, RSS) and seeded Monte Carlo trials with optional compensators and a yield against a spec |
| `glass` | Copy of the design with one glass's nd and/or Vd changed by exact amounts (audited AGF entry) |
| `load` | Load your own design file (.zmx or native) with an audit: unmodelled records stay blocking until reviewed (`allowRecords`); glasses from the file's GCAT catalogues in a Glasscat folder |
| `wavefront`, `mtf` | RMS wavefront error (centroid and chief-ray references), Strehl, Maréchal estimate; diffraction FFT MTF per field and wavelength with the diffraction limit |
| `transmission` | Radiometric losses per field and wavelength: geometric throughput, surface (Fresnel or coating) losses with polarization carried through, glass absorption, total, a per-surface ledger |
| `report` | One-call overview: system, element shapes, first-order data, per-field RMS (Gaussian and hexapolar), material sources, geometry problems, a best-focus check and suggestions |
| `library` | Index a local folder of vendor `.zmx` files (and `.agf` catalogues) once; search by EFL, diameter, type, glass or text (mm) |
| `component` | Extract a vendor part as a reusable component: geometry and glass only, every dropped vendor record audited, glasses resolved exactly, paraxial EFL/BFL |
| `insert`, `replace` | Put a component into an air gap, or swap it for an element; unit conversion, glass merging, optional `flip` |
| `guide` | The agent guide (`AGENT_GUIDE.md`), whole or by topic |

Each CLI command maps to one request: `node bin/owb.mjs request request.json` (or `-` for stdin). CLI results go to stdout (`--compact` for one line); errors go to stderr as `{"ok":false,"error":{...}}` with exit status 1.

### Options

| Calculation | Options |
|---|---|
| NSC trace | `rays` 1–1,000,000 per enabled source with positive power, or `sources:[{object,rays}]`; `multiplier` 1/4/16; `seed` uint32; `maxDepth` 1–1000; `beam:{enabled,axis,samples}` |
| Sequential trace | `rings` 2–100; `field` or (summary) `fields:"all"\|[i,…]`; `pupilSampling:"hexapolar"\|"gaussian"` and `arms` 4–64 (summary only); `seed` is accepted and ignored (deterministic sampling) |
| Diffraction | `sampling` 32/64/128; `field` |
| Any engine-backed operation | `timeoutMs`: the limit of each engine request the operation makes (a search makes one per candidate), counted from when the runtime is up. A candidate lost to it is listed under `engineFailures`; the operation fails with `TIMEOUT` when the baseline is lost |

Unknown keys are rejected, never ignored. Top-level arguments are checked against the schema (booleans, numbers and integers within their limits, enumerations, strings) and refused with `INVALID_REQUEST`; `null` does not stand for an omitted argument.

## Objectives, constraints and search

```json
{
  "variables": [{"target":"surface","id":"s6","property":"thickness","min":35,"max":50,"step":2}],
  "objective": {"metric":"rms","fields":"all","combine":"rms","fieldWeights":[1,1,1]},
  "options": {"rings":6,"pupilSampling":"gaussian","arms":12},
  "constraints": {"minCenterThickness":1,"minEdgeThickness":1,"minEdgeAirGap":0.5,"maxTotalTrack":80},
  "algorithm": "dls", "maxEvaluations": 200, "objectiveTolerance": 1e-6, "maxTimeMs": 60000,
  "verify": true
}
```

- **Metrics.** Sequential `rms`: polychromatic RMS spot radius (mm) about each field's weighted centroid, wavelength weights from the design. NSC `detectorRms` (mm) and `detectorPower` (W) come from the detector grid; `fiberPower` (W) is the power a fibre collector accepts (inside the core and NA, after end-face reflection). NSC variables may name parameters (`parameter.Front radius`).
- **Fields.** `fields:"all"` or a list; `combine` is `rms` (weighted quadratic mean, default), `mean` or `max`. Without `fields` the objective uses `options.field ?? 0` (0.1.0 behaviour) and the report carries a `coverageWarning`.
- **Pupil sampling.** The default equal-weight hexapolar sampling matches the website but over-weights the pupil edge: its RMS converges from above (measured +5.0% at 8 rings for a defocused singlet; +16–18% at 8 rings and still +2.1–2.4% at 64 rings for the F/2.4 achromat pair). `pupilSampling:"gaussian"` uses Gauss–Legendre nodes in ρ² × equally spaced azimuths (`rings` = radial nodes): 6×12 = 72 rays per wavelength converged to 1e-14 on the achromat, and 4×8 matched an independent exact tracer to 1e-9. Use it for optimisation; verify reports the hexapolar bias.
- **Feasibility.** Invalid, nonfinite and no-hit candidates never win. By default a candidate cannot lose throughput relative to the baseline in any objective field, nor image-ray retention at any field/wavelength; `minThroughput` sets an explicit floor instead. Geometry `constraints` (design units; unfolded refractive sequential systems) make violating candidates infeasible **before** they are traced. A feasible baseline is required (`INFEASIBLE_BASELINE` otherwise; explore with `evaluate`/`sweep`).
- **Algorithms.** `coordinate` (default), `pattern` (Hooke–Jeeves: exploratory moves plus acceleration along improving directions) or `dls` — damped least squares (Levenberg–Marquardt) on per-ray residuals, the standard lens-design method. For `dls` every launched ray contributes √(weight) × (image position − field centroid) in x and y, with Gaussian pupil sampling by default, so |r| is exactly the objective (weighted quadratic-mean RMS); it therefore requires a sequential `rms` objective with `combine:"rms"` and `goal:"min"`. The Jacobian is a forward difference (`fdStep`, default 1e-5 of each range) evaluated through the normal feasibility path: a probe that is infeasible or changes which rays are lost is retried on the other side, otherwise that variable is held for the iteration. Steps solve (JᵀJ + λ·diag JᵀJ)h = −Jᵀr on the free variables (variables at a bound whose gradient points outward are held), are projected onto the bounds, and are accepted only if feasible and better; λ (`damping`, default 1e-3) follows Nielsen's gain-ratio rule. Use `dls` for smooth sequential RMS problems and `pattern` for NSC detector objectives or non-smooth problems. All three are bounded local searches with fixed sampling; none establishes a global optimum.
- **Stopping.** `reason` is `step-tolerance` (all steps ≤ `tolerance` × range), `evaluation-budget`, `damping-limit` / `no-free-variables` (dls: no feasible improving step remains), `objective-tolerance` (an improving iteration gained less than `objectiveTolerance` relative) or `time-budget` (`maxTimeMs`, checked between evaluations).
- **Multi-start.** `starts: 4` (or `{count, seed}`) runs the chosen algorithm from the given design and from a seeded Latin-hypercube sample of the bounds (constraint-violating points are resampled; a start that begins below the baseline's throughput floors is pulled towards the given design, 30% of the remaining distance per attempt, until it is feasible, and `starts[].attempts` counts those moves). `maxEvaluations` is the total budget: the shared baseline takes one evaluation and each start gets floor((total − 1) / count), so the minimum is 2 × count + 1; every start uses the original baseline's feasibility floors; starts run concurrently on the Python worker pool and the result does not depend on scheduling. The report lists every start and returns the best. Measured on four real problems at an equal total budget, it did not beat a single DLS run (each start had too few evaluations to converge): use it for suspected multimodal problems with at least a single run's convergence budget per start. A start lost to an engine failure is listed with the engine's code and counted in `engineFailures`.
- **Curvature variables.** `property: "curvature"` (1/radius; 0 is flat) is usually better conditioned than radius and lets a surface bend through flat.
- **Resume.** Reports include `final` and `resume`: call `optimize` again with `design: report.bestDesign, variables: report.resume.variables` (and, for `dls`, `damping: report.resume.damping`). `dls` reports also list `iterations` (value, damping, gain ratio, step) and tag history rows with `role: jacobian|trial`.
- **Verification** (`verify:true` in `optimize`, or the `verify` operation). Sequential: the objective at increasing ring counts (default r, 2r, 4r), every design field at the densest level, and a Gaussian 16×32 reference with the measured hexapolar bias. NSC: the objective over consecutive seeds (default 5) at 4× rays, mean/standard error, plus the change when the detector pixel count is doubled. In `optimize`, baseline and best are verified with the same rules and `improvementConfirmed` requires the gain to hold at the densest sampling (NSC: mean paired improvement over common seeds > 3 standard errors).
- **NSC detector RMS is pixel-based** (pixel centres weighted by power). Summaries report `pixels.pitch` and `rmsInPixels`; reports warn when the RMS is within two pixel pitches (the 0.1.0 benchmark optimum was ~1.2 pixels). Detector size and sampling cannot be search variables.

## First-order control: solves and limits

`optimize`, `evaluate` and `sweep` accept `solves`, applied to every candidate (and the baseline) after the variables, as in a lens-design program's solve column:

- `{type: "efl", surface, value}` sets that surface's curvature so the focal length is exactly `value` (mm); `{type: "fNumber", surface, value}` does the same for |EFL| / EPD.
- `{type: "focus", surface, offset}` sets that surface's thickness so the paraxial marginal ray meets the axis at the next surface (plus `offset`).

Solves are closed-form paraxial (y–nu) calculations at the primary wavelength, valid for centred systems with mirrors; the engine's own EFL is checked against every focal-length target, so a model mismatch rejects the candidate. A solved property cannot also be a variable. `constraints.efl`, `constraints.bfl` and `constraints.fNumber` (`[min, max]`) reject candidates outside a band. Every measurement reports `firstOrder: {efl, bfl, fNumber}`.

## Image quality: wavefront and MTF

- `objective: {metric: "wavefront", reference: "centroid" | "chief"}` minimises the RMS wavefront error in waves (Gaussian pupil quadrature; DLS uses per-ray OPD residuals). Use it when the spot is close to the diffraction limit; `report` says when it is (spot within two Airy radii).
- `wavefront` reports RMS (both references), peak-to-valley, the pupil-integral Strehl ratio (up to 0.35 waves RMS; null above, where it is below ~0.01) and the Maréchal estimate, per field and wavelength, with dense sampling (24 × 48 by default).
- `mtf {options: {frequencies: [...]}}` gives tangential and sagittal diffraction MTF (scalar FFT, chief-ray reference) per field and wavelength, their weighted average (an upper bound: it ignores the relative phase of the wavelengths) and the diffraction limit at each wavelength's working f-number. Tangential and sagittal are relative to the field direction; an `orientation` note marks a system that is not rotationally symmetric, where the curves are along image y and x. `wavefront`, `mtf` and the wavefront objective refuse folded systems.

OPD uses a reference sphere centred on each wavelength's chief-ray image point with its radius to the paraxial exit pupil, so lateral colour is not part of the wavefront metric; check it with the spot metric.

## Transmission (sequential)

`transmission {options: {fields, pupilSampling, rings, arms}}` follows the same rays as the other analyses and reports, per field and wavelength (unpolarized light):

- `geometric`: share of the launched pupil that reaches the image (the trace throughput);
- `surfaces`: mean transmittance through all surface interactions, for the rays that arrive;
- `bulk`: mean internal transmittance of the glass paths, for the rays that arrive;
- `total`: mean over launched rays of each ray's full transmission (a lost ray counts 0), equal to `geometric × arriving`;
- `ledger`: each surface in turn (the share of the arriving light it passes, or reflects for a mirror, with its own s and p values) and each glass space (internal transmittance, mean path);
- `summary` per field (wavelength-weighted), `warnings` and a `note`.

Physics. An uncoated surface uses Fresnel at each ray's real angle and indices. Two orthogonal polarizations are carried through the whole system, so a tilted plate gives (Ts² + Tp²)/2. An uncoated mirror is aluminium, n = 0.7 + 7i (R = 0.946040 at normal incidence), as in the NSC tracer. Glass absorption uses the AGF internal-transmittance rows over each ray's real path, or the extinction data of a built-in glass; a glass without either counts as 1 and is named in `warnings`.

Coatings. Set a surface's `coating` with an edit, `{target: "surface", id, coating: "NAME"}`. Define a coating by value with `{target: "coating", op: "add", name, reflectance, transmittance}` (the same as for NSC). A coating name is looked up in the design's coating files, then in the files named by the design's `COFN` record and `COATING.DAT` in `OWB_CATALOG_DIR/Coatings`. `load` with `COAT` in `allowRecords` keeps the name on the surface. A coating that cannot be evaluated (for example an encrypted one) counts as uncoated and is named in `warnings`. Coating layers face the air side of a surface.

Single pass only: ghost and multiple reflections are not followed. The geometric trace is not changed. ZMX export does not write coatings; the native `.optics.json` keeps them. An ideal lens (`PARAXIAL`) is listed in the ledger with `kind: "ideal lens"` and no loss.

## Surface types (sequential)

`STANDARD`, `EVENASPH`, `ODDASPHE` and `COORDBRK`, and since 0.17.0:

- `TOROIDAL`: the y-z curve (radius, conic, y⁴…y¹⁴ terms in parameters 3–8) turned about an axis parallel to y at the radius of rotation, parameter 1. A radius of rotation of 0 is a cylinder with power in y only. A y² term (parameter 2) and Zernike extra data are refused.
- `BICONICX`: y radius and conic as usual, x radius (parameter 1, 0 = flat) and x conic (parameter 2), with the standard sag formula. Optiland's own biconic adds two separate conic sags, which is a different surface, so the adapter uses its own.
- `PARAXIAL`: an ideal thin lens with focal length parameter 1; parameter 2 (the OPD mode) is kept. It needs air on both sides.

The extra numbers can be edited and searched by name: `radiusX` and `curvatureX` (radius of rotation or x radius), `conicX` and `focalLength`, for example `{target: "surface", id, focalLength: 50}` or a variable with `property: "focalLength"`. `describe` adds a `shape` entry with these names; `inspect` lists the engine model of each such surface and takes `options.sag: {surface, points}` to report the engine's sag at given points.

What is different from a round surface:

- EFL, BFL, f-number and the `efl`/`fNumber`/`focus` solves use the y section. When x differs, trace and merit results carry a warning saying so, and `report.firstOrder.note` repeats it.
- `mtf` uses the working f-numbers along image x and y for the sagittal and tangential frequency axes (`workingFNumberX`, `workingFNumberY`, `diffractionLimitSagittal`). A system without a focus on one axis, such as a single cylinder lens, is refused. These systems are never rotationally symmetric, so a field off the y axis gets the orientation note. The PSF (`diffraction`) is refused when x and y differ.
- `geometry` takes the smallest edge thickness around the rim.
- Element flip negates the radius of rotation, the y terms and the x radius; `rescale` scales the radius of rotation, the x radius and the focal length.
- Through a `PARAXIAL` surface, ray positions are exact (a collimated beam meets at f, image height f·tan θ, 1/s′ = 1/f + 1/s). The optical path the engine adds there is right only for a collimated beam on the axis, so `wavefront`, `mtf`, `diffraction` and the wavefront metric are refused for designs that contain one.
- NSC lens placement still takes `STANDARD` and `EVENASPH` surfaces only.

Since 0.18.0, `IRREGULA` follows the standard "Irregular" surface. It is a `STANDARD` shape (radius, conic) with eight parameters:

| Parameter | Name | Meaning |
| --- | --- | --- |
| 1, 2 | `decenterX`, `decenterY` | decentre (design units) |
| 3, 4 | `tiltX`, `tiltY` | tilt about x, then about y (degrees) |
| 5, 6, 7 | `irregularSpherical`, `irregularAstigmatism`, `irregularComa` | Zs, Za, Zc (design units) |
| 8 | `irregularAngle` | θ (degrees) |

- Sag = standard sag + Zs·ρ⁴ + Za·ρ′y² + Zc·ρ²·ρ′y, with ρ = (x, y)/semi-diameter and ρ′y = ρy·cos θ − ρx·sin θ.
- The terms are normalised to the semi-diameter, so a positive semi-diameter is required. ZMX export writes it as fixed (`DIAM … 1`); a ZMX surface with an automatic semi-diameter is refused on import.
- The surface is decentred, then tilted about x, then about y, around its own vertex. Rays return to the nominal frame after it, so later surfaces do not move. The clear aperture moves with the surface.
- The parameter order is taken from the task definition and a sample ZMX file that has eight `PARM` values. It has not been checked against an independent reference, which is not available here.
- With all three terms zero the engine uses its standard surface, so a decentred or tilted `IRREGULA` traces like an element decentre or tilt of that one surface.
- Small tilts do not count as a fold for `wavefront` and `mtf`. A surface with any non-zero parameter makes the system not rotationally symmetric.
- Element flip turns the part about its y axis: decentre x, tilt about x, Zs, Za, Zc and θ change sign. `rescale` scales the decentres and Zs, Za, Zc, not the angles.
- Paraxial values and solves use the base radius only.

Edits on a `STANDARD` surface turn it into `IRREGULA` (on an `IRREGULA` surface they set its values; other types are refused):

- `{"target":"surface","id":"s3","decenter":[x,y]}` (design units);
- `"wedge":[about x, about y]` (degrees), or `"tir":[x,y]`: total indicator runout across the full clear diameter, tilt = atan(TIR / (2·semi-diameter));
- `"irregularity":{"fringes":W,"wavelength":0.6328,"angle":0}`: Zs = Za = λ·W/4 (see Tolerancing);
- any of the eight names above, for example `{"target":"surface","id":"s3","tiltX":0.02}`.

## Your own ZMX designs and the catalogue data folder

`load {file}` reads a whole design. Records the importer does not model keep the design blocked until you list them in `allowRecords` after review (`"non-optical"` covers records with no effect on the nominal geometric rays: POPS, display and drawing records, tolerance data, surface IDs). Floating apertures (`FLAP`) are optical: every import reads them as circular apertures where the semi-diameter is fixed (on an automatic semi-diameter a source tool never clips, and neither does the import), so rays outside a lens edge are lost as in the source design, and `load` lists them under `audit.floatingApertures`. A partial review never unblocks a design; once every record is reviewed, the allowed records are removed from the retained file records and the original text is kept as `originalSource`. Model/pickup glasses and curvature solves cannot be allowed in a design (they would stop acting during optimisation). Multi-configuration files are refused. `GFAC` (a pupil apodization other than uniform) blocks until allowed knowingly; the unpolarized `POLS` default needs no allowance; `RAIM` is read from its second value. A glass whose catalogue reference temperature is not 20 °C blocks at load time, and a glass rejected in its catalogue and taken from built-in data is announced in `audit.warnings`. `allowRecords` may be a single string.

Set `OWB_CATALOG_DIR` to a catalogue data folder (the one holding `Glasscat` and `Stockcat`) to give the toolkit glass and stock-lens catalogues:

- glasses of loaded designs and extracted parts come from the AGF catalogues their `GCAT` record names, in that order, as the catalogue search order resolves them (`audit.glassSources`);
- `library {}` (no directory) searches every `.zmf` stock catalogue in `Stockcat`; indexing reads only the record headers (about 20,600 parts in 2 s), and a search decodes and classifies only the parts its EFL and text filters leave;
- `component {file: "<catalogue>.ZMF", part}` extracts a catalogue part and checks the engine's EFL (at the part's primary wavelength) against the catalogue's, which is stored to four significant figures.

Catalogue files are read where they are, never copied into this package. `node bench/stockcat-check.mjs` extracts every catalogue part and reports how many match their catalogue EFL and why the others cannot be used.

## Vendor parts (Thorlabs and other .zmx files)

Stock-lens downloads are usually ZMX files of a demonstration system: the part plus vendor settings (ray aiming, polarisation, OPD reference, physical-optics records on every surface, coatings). Importing such a file as a design stays blocked (`PHYSICS_REJECTED`), because those records cannot be ignored silently. `component` takes just the part:

- **Kept:** surface type, radius, thickness, glass, conic, aspheric terms, semi-diameter and clear apertures. Surface IDs become `c1…cn` (or your `prefix`); the first surface is the stop of the stand-alone part, the object is at infinity.
- **Audited, not carried over** (`audit.dropped`): system records (the target design defines its own), `POPS` (no effect on geometric rays), `COAT` (the extracted part does not carry it; `load` keeps it for `transmission`), display and drawing records, semi-diameter solves (the saved value is kept).
- **Blocking:** anything else on the extracted surfaces (scattering, solves, pickups, model glasses, unknown records), until you have reviewed it and pass `allowRecords`. Use `from`/`to` to extract part of a file.
- **Glass:** resolved exactly from the built-in catalogues or an AGF (`agf`, `agfFiles`, or any `.agf` next to the `.zmx`). Nothing is substituted: Thorlabs 354710-C uses LightPath **D-ZK3M**, which is not in the built-in data, so it is refused until you supply that AGF.

```sh
node bin/owb.mjs library examples/vendor-library-synthetic --spec filter.json      # filter.json: {"efl":[45,55],"type":"doublet"}
node bin/owb.mjs component examples/vendor-library-synthetic/SYN-ACH-50.zmx --out part.json
node bin/owb.mjs replace examples/achromat-pair.optics.json --component part.json --from s1 --to s3 --out swapped.optics.json
node bin/owb.mjs insert design.optics.json --component part.json --before image --gap-before 5 --gap-after 40 --flip --out new.optics.json
node examples/vendor-swap.mjs [folder]     # search, try each part both ways round with refocus, verify the best
```

`insert` and `replace` convert units (radii, thicknesses, apertures and aspheric coefficients, A·k^(1−p)), merge glasses (a clashing definition of the same name is refused), name the new surfaces `L1.1…` and keep the gap after a replaced element unless `gapAfter` is given; a stop inside a replaced range moves to the new part. `flip:true` reverses a part exactly (order, radii, aspheric terms, media). Then optimise the gaps and the image distance; the vendor radii are fixed. `library` caches its index per folder in the running session (`refresh:true` re-reads it); entries give `status` `ok`, `glass-missing`, `blocked`, `trace-failed` or `unreadable` with the reason. `examples/vendor-library-synthetic/` contains made-up vendor-style files for tests and demonstrations; they are not vendor data. A search also returns `unavailable`: the parts it skipped, with their status and the glasses they need, so a missing catalogue never hides the best match silently.

**Glass data for vendor parts.** A part's glasses come from data embedded in the file, then from supplied AGF catalogues in the order of the file's `GCAT` record, then from the built-in catalogue. Name catalogue files after the `GCAT` names, for example `SCHOTT.AGF`. `audit.glassSources` records each choice, and library entries show it as `glassData`.

**Real Thorlabs files.** `scripts/fetch-thorlabs-zmx.sh DIR` downloads 16 Thorlabs stock lenses from their product pages: N-BK7 plano-convex LA1951–LA1608 (f = 25–75 mm) and AC254-030-A to AC254-100-A achromats. It also installs Schott's official glass catalogue as `SCHOTT.AGF`, and checks every file against recorded SHA256 hashes. The files are not redistributed here. `OWB_VENDOR_DIR=DIR npm test` then runs `tests/vendor-thorlabs.test.mjs`, which is skipped otherwise. Expected statuses follow from the `.agf` files in the folder.
- **Prescriptions:** every one matches Thorlabs' published radii and centre thicknesses.
- **Focal lengths:** the traceable parts match the published f and BFL to 0.07 mm (table rounding to 0.1 mm; largest deviation AC254-100-A's BFL, 0.064 mm), and an independent paraxial trace from their AGF coefficients to 1e-9. SF5/SF10 come from the Schott catalogue.
- **AC254-060-A** needs Hoya's FD10. With `HOYA.AGF` added by hand (the script cannot fetch it), it gives f = 60.065 / BFL = 54.256 mm against the published 60.1 / 54.3 mm.
- **Catalogues are read glass by glass.** Some glass makers' catalogues contain entries the strict inherited parser rejects; Hoya's has 12 glasses with a "no data" transmission of −999. Those glasses are left out and listed under the catalogue's `rejected`; the rest of the catalogue stays usable, and nothing is repaired.
- **AC254-080-A** is blocked on an undocumented `MAZH` record unless it is allowed. Allowed, it gives the published f = 80.0 / BFL = 75.3 mm.

In `examples/vendor-swap.mjs` on that folder, AC254-050-A replaces the f/5 singlet preset and lowers the refocused all-field RMS from 0.0286 to 0.0079 mm. AC254-045-A follows closely at 0.0080 mm.

## Tolerancing

```json
{
  "tolerances": [
    {"target":"surface","id":"s3","property":"radius","relative":0.002},
    {"target":"surface","id":"s2","property":"thickness","delta":0.05,"distribution":"normal"}
  ],
  "compensators": [{"target":"surface","id":"s6","property":"thickness","min":40,"max":48}],
  "compensation": {"algorithm":"dls","maxEvaluations":12},
  "objective": {"fields":"all"}, "options": {"rings":6,"pupilSampling":"gaussian"},
  "trials": 200, "seed": 7, "spec": 0.045
}
```

`node bin/owb.mjs tolerance examples/achromat-pair-optimized.optics.json --spec examples/tolerance-achromat.json --workers 4`

- **Tolerances.** Any search-variable property (`radius`, `curvature`, `thickness`, `conic`, `params.N`, `radiusX`, `curvatureX`, `conicX`, `focalLength`, NSC `position.N`/`parameter.N`), as an absolute `delta` or a `relative` fraction of the nominal value.
- **Glass melt tolerances (sequential).** `{"target":"glass","name":"N-BK7","property":"index"|"abbe","delta":…,"surfaces":["s2"]?}`.
  - **What changes:** `index` is an absolute n_d change and `abbe` an absolute V_d change. They apply to every surface using the glass, or only the listed ones (for example one element from a separate melt). Groups of the same glass must not share surfaces.
  - **How the glass is built:** each perturbed glass is an exact AGF entry, n′² = α + s·n² (or n′ = β + t·n for formulas defined in n), with α and s solved so that n_d and V_d (d, F, C lines) change by exactly the requested amounts.
  - **Catalogue glasses** are first converted to an exact AGF Sellmeier entry, audited against the catalogue to 1e-12.
  - **Audit:** before any trial, every glass's extreme perturbations are checked through the engine (targets, and the transform at every design wavelength); the report includes it as `glassAudit`.
  - **Single melt:** `{"operation":"glass","name":"N-BK7","deltaIndex":0.0005,"deltaAbbe":-0.3}` returns one such design.
  - Example: `node bin/owb.mjs tolerance examples/achromat-pair-optimized.optics.json --spec examples/tolerance-achromat-glass.json --workers 4`.
- **Element decentre/tilt (sequential).** `{"target":"element","from":"s4","to":"s6","property":"decenter.x"|"decenter.y"|"tilt.x"|"tilt.y"|"tilt.z","delta":…}` (design units; degrees).
  - **How it is applied:** each perturbed element gets coordinate breaks on a copy, pivoting about its front vertex; downstream surfaces keep their positions.
  - **Compensators:** one on the gap after a perturbed element acts along the system axis.
  - **Aiming:** if an element at or before the stop is perturbed while the design uses paraxial ray aiming, the report warns. Paraxial aiming keeps aiming at the nominal pupil, so use `aiming:"robust"` when the stop moves with the element. Robust aiming is several times slower per evaluation.
  - The same perturbation is available as an edit: `{"target":"element","from":"s4","to":"s6","decenter":[0,0.05],"tilt":[0.1,0,0]}`.
  - Example: `node bin/owb.mjs tolerance examples/achromat-pair-optimized-robust.optics.json --spec examples/tolerance-achromat-alignment.json --workers 4`.
- **Surface irregularity, wedge and decentre (sequential, 0.18.0).** `{"target":"surface","surface":"s3","property":…,"delta":…}` on a `STANDARD` surface with a semi-diameter. The copy becomes `IRREGULA`; other surface types are refused.
  - `irregularity`: `delta` in fringes at the test wavelength `wavelength` (µm, default 0.6328). The model is half spherical, half astigmatism: Zs = Za = λ·W/4, so the sag change at the edge on the astigmatic axis is λ·W/2. `angle` (degrees) turns the astigmatism. Sensitivity uses `angle` or 0. In Monte Carlo a missing `angle` is drawn uniformly in [0, 180) degrees per trial from the seeded generator; the trials report it under `irregularityAngles`.
  - This model does not represent mid-spatial-frequency errors, measured surface maps or higher-order terms. Coma (Zc) is not used by the tolerance.
  - `wedge.x`, `wedge.y`: tilt of the surface about x or y, in degrees. `tir.x`, `tir.y`: the same tilt given as runout in design units across the full clear diameter, tilt = atan(TIR / (2·semi-diameter)). `wedge` and `tir` on the same axis of one surface are one quantity and are refused together.
  - `decenter.x`, `decenter.y`: decentre of the single surface, in design units.
  - Sensitivity rows, allowed deviations and the report carry `unit` (`fringes`, `degrees` or the design unit). They take part in RSS, the budget search, Monte Carlo and compensation like the other tolerances.
  - Example: `node bin/owb.mjs tolerance examples/achromat-pair-optimized.optics.json --spec examples/tolerance-achromat-surfaces.json --workers 4`.
  - Distributions: `uniform` on [−d, d] (default), `normal` (σ = d/2, truncated at ±d) or `endpoint` (±d).
- **Sensitivity.** Each tolerance alone at +d and −d, ranked by worst degradation. The report adds the root-sum-square and linear worst-case totals; both are first-order estimates that ignore interactions.
- **Allowed deviations** (`budget: {relative}` or `{absolute}`; inverse sensitivity). For each tolerance alone, the largest deviation up to its `delta` that changes the objective by no more than the budget (a fraction of the nominal value, or objective units), searched at ±deviation.
  - **Reported:** `inverse.rows`, tightest first, with `allowable`, the change at that deviation and the side that limits it. `reachedDelta` marks a tolerance that stays within budget up to its delta. If even delta/1024 costs more than the budget, `allowable` is null with `belowSearch`. `infeasible` gives the reason when the limit is an infeasible perturbation rather than the budget: an RMS objective keeps the default throughput floor (no light lost), so set `objective.minThroughput` to tolerance a spot size while some light is lost.
  - **Method:** the ±delta results of the sensitivity pass are reused; otherwise a bisection on a logarithmic scale between delta/1024 and delta, 8 steps (about 3 % resolution), at most 20 extra evaluations per tolerance. Compensators are not applied in this search.
  - **Use:** set generous deltas, run with `trials: 0`, compare the allowable deviations with what manufacturing can hold, then run a Monte Carlo with the chosen values.
- **Monte Carlo.** Every trial draws all tolerances independently from a seeded generator. Trial *k* is the same draw whatever the trial count or worker count.
  - Reported: mean, standard deviation, percentiles (10/50/80/90/97.7), best/worst, and the worst trials with their deviations.
  - `spec` gives a yield, in which failed trials count as not passing.
- **Compensators.** Bounded variables re-optimised for every perturbed design (DLS by default for sequential RMS objectives, pattern otherwise). The nominal is compensated too, and changes are measured from that compensated nominal.
- **Failures.** A perturbed design that loses light (default floor: nominal throughput and per-wavelength ray retention), violates a geometry constraint or fails to trace is a failed trial and is counted by cause. Power objectives (`detectorPower`, `fiberPower`) have no default throughput floor, because the lost power is what they measure; a trial with no signal at all still fails.
- **NSC groups.** Tolerance or compensate a placed part or fibre bundle through its anchor's `position.N`; for example, a collection fibre re-aligned per trial.
- **Not modelled:**
  - glass inhomogeneity, birefringence and partial-dispersion deviations (n_d/V_d melt deviations are supported);
  - surface irregularity;
  - clearances of tilted elements to their neighbours (centre/edge thickness constraints are evaluated on the unperturbed layout). For NSC designs, `constraints.noNewOverlaps` makes a trial whose parts or mounts collide a failed trial.

## Studio: the graphical interface

```sh
node bin/owb.mjs studio            # opens http://127.0.0.1:<port>/ in your browser
node bin/owb.mjs studio --port 4317 --no-open
```

Studio opens a biconvex singlet in the local engine. The browser interface has no package dependencies or build step.

![Studio with the singlet, ray layout, selected front surface and lens data](../docs/studio.png)

1. **Open a design.** Use **File** for presets, a local path or a file picker, or drop one `.zmx` or `.optics.json` file onto Studio. Check **Messages** for import details. Click the design name to rename it.
2. **Select and edit.** Pick a surface or object in **Optical system**, the drawing or the data grid. The **Inspector** follows the selection. Edit fields directly or use a slider for a live preview. Enter commits a field, Escape cancels it and Tab advances. An entire slider drag is one undo step.
3. **Explore the layout.** Drag the background to pan, scroll or pinch to zoom and double-click to fit. With the canvas focused, use the arrows, +, − and 0. Drag a movable element to adjust its placement. Holding Shift locks the axis. Ray visibility, wavelength filters and projection changes redraw the existing sample. The wavelength filter affects only the preview. **Save SVG** includes the full spectrum when rays are on.
4. **Check the design.** **Run report** opens the sequential report. **Run trace** traces a non-sequential design. If you change source ray counts for a full trace, **Use design rays** restores the prescription’s counts. Overrides stay with the open design. Results from older edits are marked as stale. Use **More** above the bottom panel to find every tool available for your design.
5. **Save project** downloads a native `.optics.json` file. **File** also offers `.zmx` export and a placements CSV for non-sequential designs. Save before closing or reloading the page.

Use the **Design** menu to switch to **Editor**, **Analysis** or **Viewport only**, toggle the dark theme or reset the workspace. Drag a divider or focus it and use the arrow keys to resize a panel. Double-click a divider to reset it. On a phone, use **Layout**, **Elements**, **Inspector** and **Panels** at the bottom, with theme and history controls under **File**. The browser remembers panel sizes, tab choices and theme locally.

Press **Ctrl+K** (**⌘K** on Mac) to find actions, panels or individual elements. Use **Ctrl+O** to open, **Ctrl+S** to save, **Ctrl+Enter** to run, **Ctrl+Z** to undo and **Ctrl+Shift+Z** to redo. On Mac use ⌘ in place of Ctrl.

| Design | Available tools |
| --- | --- |
| Sequential | Lens data, spot diagram, ray fans, wavefront and MTF |
| Non-sequential | Object data, sources, trace, detector viewer, size and collisions, and fibre bundles |
| Both | System settings, report, optimisation, tolerancing, catalogue parts and the session message log |

Designs stay in the Studio process. The page holds handles and sends edits. Studio listens on 127.0.0.1 only and checks the Host header. API calls must carry the random token embedded in the page it served.

**Features outside the local Studio**
- the 3D viewport;
- the node graph of placement relationships;
- motion;
- beam-width analysis;
- the coherent workspace.

The studio keeps up to 400 designs of a session in memory and releases the ones the page can no longer reach (dropped undo steps, discarded redo branches, superseded results); save a project to keep it.

## Sessions and performance

The CLI starts a fresh process per command (~1.3–1.4 s, dominated by Python imports). For repeated work keep one runtime warm:

- **JavaScript:** one `Workbench` per session; `await wb.warmup()` starts Python and the compiled worker early; always `await wb.close()`.
- **JSON-lines:** `node bin/owb.mjs serve` — one request per line → `{"id","ok":true,"result"}` or `{"id","ok":false,"error"}`.
- **MCP:** `node bin/owb.mjs mcp` (local stdio) with session design handles.
- **Concurrent searches:** sequential evaluations go through `engine.merit`, which takes a free worker from the pool instead of the request queue. Independent searches (multi-start, tolerancing trials with compensators, or your own concurrent `optimize` calls on one `Workbench`) therefore run in parallel, with results independent of scheduling.
- **Parallel Python workers:** on by default, with half the machine's cores and at most four processes; `new Workbench({pythonWorkers: n})`, or `--workers n` on the CLI, `serve`, `mcp` and `daemon start`, sets the number (`1`: one process). Independent sequential evaluations are spread over that many Python processes: `evaluate` candidates, `sweep` values, `verify` levels, both directions of a coordinate-search step, and DLS Jacobian probes. Results are bit-identical to one worker (each evaluation builds its prescription from scratch; tests and the benchmark compare hashes of every result). Measured speed-ups at 4 / 8 workers: evaluate 3.3× / 4.1×, sweep 3.2× / 4.2×, verify 3.0× / 3.2×, 8-variable DLS 2.5× / 2.9×; coordinate search 1.7× (only its two directions are independent); pattern search and NSC tracing are unchanged (NSC already uses 10 compiled threads). Each worker is a ~200 MB Python process; extra workers start in parallel (1.25 s for one, 1.5 s for four, 2.2 s for eight on the reference machine) and only when a batch first needs them, or with `warmup({workers: true})`. A crash or timeout restarts only the affected worker and fails only its in-flight item; a search repeats an evaluation lost to a crash once, and lists candidates it could not evaluate under `engineFailures`.
- **Daemon for CLI-driven agents:** `node bin/owb.mjs daemon start`, then add `--daemon` to commands or set `OWB_DAEMON=1` (`auto` falls back to a local process; a path selects a socket). Measured 80–86 ms per CLI call instead of 1.33–1.40 s. `daemon status|stop`; it exits after 30 idle minutes (`OWB_DAEMON_IDLE_MS`), never while a request is still running. The socket lives in a user-only directory; the daemon reads and writes no user files. A second `daemon start` reports the running daemon instead of taking its socket. With `--daemon`, `--timeout` goes with the request, while `--python`, `--backend`, `--threads` and `--workers` belong to `daemon start` and are refused.

Fast paths and scene reuse:

- Sequential summaries and searches use a metrics-only evaluator (`headless/seq_merit.py`) that runs the same construction, aiming and intersection validation as the full trace but skips display arrays; multi-field objectives evaluate all fields in one request. Full traces are unchanged.
- NSC position-only changes reuse the audited translation-only scene update (`live-placement.py` → `updatePlacements`) instead of a full Python audit/export and preparation; anything beyond finite XYZ placement falls back to full preparation. With one thread the patched result is bit-identical to a fresh preparation (`tests/parity.test.mjs`). Trace results report `preparation` (`full`, `translation-patch`, `source-update`, `cached-scene`, `reused`) and a `timing` breakdown (boot, Python, compiled preparation, native tracing, result handling).
- NSC summaries are computed beside the tracer, so detector grids and ray paths are not copied unless `full:true`.
- Object moves patch the prepared scene even when the seed or ray counts change in the same request, and a patch is preferred to the scene cache, avoiding repeated full preparation.
- Prepared NSC scenes are reused across seeds and ray counts: a new seed or new per-source ray counts re-seeds the prepared scene (`source-update`), and the last four prepared scenes are kept (`cached-scene`). With one thread the results are bit-identical to a fresh preparation (`tests/compiled-engine.test.mjs`).

## Errors and recovery

Every failure has `code`, `message`, `retryable`, and optionally `hint` and `details` (`catalog.errorCodes` lists them). Examples: `INVALID_OPTIONS` (with supported keys), `PHYSICS_AUDIT_FAILED` (with `details.issues[{object,message}]`), `PHYSICS_REJECTED` (unresolved glass, failed intersection check, blocked import records), `INFEASIBLE_BASELINE`, `ENGINE_UNAVAILABLE` (with an `OWB_PYTHON` hint), `ENGINE_CRASHED`/`TIMEOUT` (retryable: the runtime restarts on the next request; the failed request is never repeated automatically), `UNKNOWN_HANDLE`. A failed request never ends a session.

## MCP for AI agents

Launch `node /absolute/path/to/headless/bin/owb.mjs mcp` as a local stdio server (`examples/mcp-config.json`; replace both paths).

- **Tools:** `owb_guide`, `owb_catalog`, `owb_status`, `owb_create`, `owb_import`, `owb_describe`, `owb_report`, `owb_edit`, `owb_validate`, `owb_inspect`, `owb_trace`, `owb_layout`, `owb_geometry`, `owb_material`, `owb_diffraction`, `owb_library`, `owb_component`, `owb_insert`, `owb_replace`, `owb_evaluate`, `owb_sweep`, `owb_optimize`, `owb_verify`, `owb_tolerance`, `owb_glass`, `owb_export`, `owb_list`, `owb_release`. Their input schemas are generated from the same definitions as the `schema` operation. Also `owb_load`, `owb_wavefront`, `owb_mtf` and `owb_transmission`.
- **Handles:** create/import/edit/insert/replace/glass return a new `designId`; evaluate/sweep/optimize retain a feasible best design (`bestDesignId`); `owb_component` returns a `componentId` for insert/replace. Handles are session-local (max 128): export before stopping.
- **Resources:** `owb://guide` and `owb://guide/<topic>` (the agent guide), `owb://schema`, and `owb://design/<designId>` (native JSON of every held design).
- **Prompts:** `improve_design`, `swap_vendor_part` and `tolerance_review` give a complete procedure (which tools, which settings, what to verify and report).
- **Files:** MCP reads the local files you name (`owb_component` file, `owb_library` directory) and never writes user files.

## Units, identifiers and physical limits

Geometry edits use `design.units` (`MM`, `CM`, `M`, `IN`, `INCH`); engine lengths and RMS radii are mm; NSC power is W; wavelengths are µm (**785 nm is `0.785`**); object pose `[x,y,z,tiltX,tiltY,tiltZ]` with angles in degrees. Sequential surfaces have stable string IDs; NSC objects use 1-based prescription indices; NSC parameter indices are 1-based. Use returned IDs; edits keep NSC source records consistent — do not rewrite `objects` and source text independently.

The package retains the engine's unsupported-model checks and material/coating audits. It does not claim external-solver equivalence. Binary `.zos`, mixed sequential/NSC tracing and the coherent workspace are rejected. Imported ZMX files with unrecognised records stay blocked (`PHYSICS_REJECTED`). Diffraction remains scalar far-field, on-axis, centred, image in air, primary wavelength. Sequential geometric ray fractions are not radiometric throughput. Detected/input power for a transmissive detector can include repeated crossings. A ray the compiled engine cannot resolve (for example one grazing a rim or touching coincident solids) stops there: its power is `metrics.unresolvedPower`, `unresolved` lists the first events, the trace warns, and searches reject candidates losing more than 0.1 % this way; the Python reference backend still rejects such a trace. The inherited strict glass lookup resolves `BK7` to Optiland's `N-BK7` data; audits and `material` now report this as a warning rather than silently.

## Tests

`npm test` (over 300 tests with `OWB_PYTHON` set; tests that need downloaded Thorlabs files (`OWB_VENDOR_DIR`) or a local catalogue data folder (`OWB_CATALOG_DIR`) are skipped without them; at most three test files run at once to bound memory) covers model round-trips, interfaces and the CLI, independent reference optics (Schott Sellmeier index, thick-lens EFL/BFL, exact vector-Snell and reflection spot RMS, CM/MM and asphere-coefficient unit scaling, the analytic incoherent Fresnel slab with absorption and energy balance, compiled NSC RMS vs exact tracing), bit-identical parity of fast paths, error codes, crash and timeout recovery, multi-field optimization and tolerancing, daemon and JSON-lines sessions, vendor-component extraction, NSC building blocks, Raman transport and collection physics, unresolved rays and scene reuse, and source-manifest checks.

Multithreaded floating-point reductions can differ in the last bits between runs; compare NSC results with tolerances (single-threaded runs are exactly repeatable). `OWB_CACHE_DIR` chooses the extraction cache; `OWB_DEBUG=1` adds Python tracebacks on stderr. Keep stdout machine-readable in serve/MCP/daemon modes.

Original model/editor helpers are under `lib/optics/`; runtime assets and notices under `public/engine/`; C++ source in `engine/native/` (rebuild script `scripts/build-compiled-engine.sh`, Emscripten via `EMSDK_DIR`; not needed to run). Retain the third-party licences, including `NSC-LICENSE.txt`, the compiled-engine notices, the Optiland wheel metadata and `tests/fixtures/LICENSE-ray-optics.txt`. The MCP transport follows the [stdio specification](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports) and [tool contract](https://modelcontextprotocol.io/specification/2025-06-18/server/tools); it is not a hosted endpoint or an installed plugin.
