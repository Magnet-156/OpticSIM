# Optical Workbench — guide for AI agents

<!-- section: overview -->
## Overview

A local optical-design engine for sequential lenses and non-sequential (NSC) systems. Every call is a JSON request `{"operation": ..., ...}` through MCP tools (`owb_*`), the JavaScript `Workbench`, JSON-lines (`serve`) or the CLI. Results are JSON; failures carry `code`, `retryable` and `hint`. People can use the same engine through a graphical interface: `node bin/owb.mjs studio` (local, in the browser).

**Units:**
- Geometry is in the design's units (usually mm).
- Wavelengths are in µm (785 nm = 0.785).
- Angles are in degrees.
- Engine results are in mm (lengths, spot radii) and W (power).

**Identifiers:** sequential surfaces have stable string IDs ("s1", "L1.2"); NSC objects use 1-based indices. Always read IDs from `describe` or `report`.

<!-- section: workflow -->
## Design loop

1. **Start:** `create` a preset, or `load` your own design file (.zmx or .optics.json). `load` keeps unmodelled records blocking until you review them (`allowRecords`; `"non-optical"` covers records without effect on geometric rays), lists every dropped record, and takes glasses from the catalogues named in the file (`GCAT`, from `OWB_CATALOG_DIR/Glasscat` or `glassCatalogs`). Read `audit` before trusting the design.
2. **Understand it:** call `report` once. It gives first-order properties, element shapes, per-field RMS, material sources, geometry problems, a best-focus check and suggestions. To see the system, or to show it to the user, call `layout` (an SVG picture of the parts and traced rays).
3. **Change it:** use `edit` (surface/object/system/element edits), or add stock parts (see the vendor-component section below).
4. **Search:** run `optimize` with:
   - `objective.fields:"all"`;
   - `options.pupilSampling:"gaussian"`;
   - geometry `constraints` (minCenterThickness, minEdgeThickness, minEdgeAirGap, maxTotalTrack);
   - **first-order control:** `solves` hold the focal length or f-number exactly (`{type:"efl"|"fNumber", surface, value}` on a curvature that is not a variable; an efl value is in the design's length units) and the image at paraxial focus (`{type:"focus", surface}`); `constraints.efl/bfl/fNumber: [min, max]` reject candidates outside a band. Without either, minimising spot size can quietly change the focal length;
   - `algorithm:"dls"` for radii/thicknesses (use `curvature` variables when a surface may go through flat), or `"pattern"` for NSC/detector objectives;
   - **near the diffraction limit** (`report` says when the spot is within two Airy radii): `objective.metric:"wavefront"` (RMS wavefront error in waves), then judge with `wavefront` (Strehl) and `mtf`.
5. **Verify:** call `verify` on the best design (denser sampling, all fields; NSC: seeds and detector resolution), and `wavefront` / `mtf` for image quality.
6. **Tolerance:** call `tolerance` with realistic manufacturing (radius, thickness), alignment (element decentre/tilt) and glass (index, abbe) deviations, plus a focus compensator. Report the percentiles and the yield.
   - **Surface errors** (0.18.0): `{"target":"surface","surface":"s3","property":"irregularity","delta":1}` (fringes at 0.6328 µm unless `wavelength` is given), `wedge.x`/`wedge.y` (degrees), `tir.x`/`tir.y` (runout across the clear diameter, design units) and `decenter.x`/`decenter.y` on a `STANDARD` surface with a semi-diameter. Irregularity is half spherical, half astigmatism; it does not represent mid-spatial-frequency errors or measured maps. Without `angle`, Monte Carlo draws the astigmatism angle per trial and reports it in `irregularityAngles`.
   - **Allowed deviations** (inverse sensitivity): add `budget: {relative: 0.02}` (or `absolute`, in objective units). For each tolerance alone, the report's `inverse.rows` give the largest deviation up to its `delta` that costs no more than the budget, tightest first. Use a `delta` above what you expect to allow; `reachedDelta` means the tolerance is harmless up to its delta. Compare the allowable deviations with what manufacturing can hold (for example machining classes) to find the parts that need tighter features, a compensator or alignment, then confirm with a Monte Carlo of the chosen values.
7. **Save:** `export` the design (native JSON keeps everything) and keep the reports.

Use one session for the whole loop (MCP handles, `serve`, or `node bin/owb.mjs daemon start` plus `--daemon` for CLI calls). Parallel evaluations run on a pool of Python processes (by default half the cores, at most four; `--workers N` changes it). A session also keeps prepared NSC scenes (see the NSC section under Speed).

<!-- section: components -->
## Using vendor parts (Thorlabs and other .zmx files)

1. **Build a library.** Either put vendor `.zmx` files (and any `.agf` catalogues they need) in a folder and call `library {directory}`, or use stock catalogues: with `OWB_CATALOG_DIR` set to a catalogue data folder, `library {}` searches its `Stockcat` (`.zmf`, thousands of parts from many vendors) and takes glasses from its `Glasscat`.
   - Each entry gives: type (plano-convex, achromat/cemented doublet, asphere, window), diameter, length and paraxial EFL/BFL in mm, glasses, and status.
   - Search the index: `library {directory, efl:[45,55], diameter:[20,30], type:"doublet"}`.
2. **Extract a part:** `component {file}` (or `{text, filename}`); for a stock catalogue `component {file: <catalogue .zmf>, part}`. Catalogue parts are checked automatically: `properties.catalogueCheck` compares the engine's EFL with the catalogue's (four significant figures); do not use a part whose check disagrees.
   - It keeps only geometry and glass, and lists every dropped vendor record in `audit.dropped` (system settings, coatings, physical-optics and display records).
   - Records that may change the optics block extraction; review them before passing `allowRecords`.
   - Use `from`/`to` to extract only part of a file, for example a lens without its window.
3. **Put it in a design:**
   - `insert {design, component, before:"s4", gapBefore, gapAfter, flip}` adds the part into an air gap.
   - `replace {design, component, from, to}` swaps an element; the following gap is kept by default.
   - `flip:true` reverses the part (light enters the other face).
   - Inserted surfaces get IDs `L1.1`, `L1.2`, …; units are converted.
4. **Then optimise the gaps** (thickness variables of the surfaces before and after the part). Vendor radii are fixed by the part: do not vary them unless you are designing a custom element.

**Glass data is never substituted.** If a part's glass is not in the built-in catalogues, extraction fails with `glass-missing` / `PHYSICS_REJECTED`. Examples: LightPath D-ZK3M in some aspheres; legacy Schott SF5/SF10 and Hoya FD10 in some Thorlabs achromats. Put the glass maker's AGF catalogue in the library folder (then `refresh:true`), or pass it as `agf`.
- **Name catalogue files** after the `GCAT` names in the vendor files, for example `SCHOTT.AGF`. Supplied catalogues are searched in the file's `GCAT` order.
- **Check `audit.glassSources`** (library: `glassData`) to see where each glass came from: an AGF catalogue or the built-in data.
- **Rejected catalogue entries** (for example a "no data" transmission of −999) are left out glass by glass. They are listed under the catalogue's `rejected` and, for a part that needs one, as `rejectedIn`.

**Skipped parts are reported.** A `library` search returns `unavailable`: the parts it could not consider, grouped by status, and the glasses they need. The closest match may be among them; for example, AC254-050-A needs SF10. Tell the user which catalogues would add them instead of silently settling for what is available.

**Undocumented records block extraction.** For example, `MAZH 0 0` appears in Thorlabs' AC254-080-A file. Before passing `allowRecords`, compare the extracted part's EFL and BFL (`component` → `properties`) with the vendor's published values, and say in your report that you allowed the record.

<!-- section: nsc -->
## Non-sequential (NSC) building blocks

For Raman collection, read `guide raman` or `owb_guide` with `topic:"raman"`. Use the actual pump and return path in this design. `describe.ramanSetup` lists the available inputs.

Build and change NSC systems with `edit`; `catalog` → `editing` gives every field. Nothing here chooses a part, a position or a coating: each value is your input.

- **Objects:** `{target:"object", op:"add", type, comment, reference, position, material, parameters, coatings}` creates an object with all its fields in one edit.
  - `parameters` keys are 1-based indices or names, for example `"Front radius"` (`describe` and `catalog` list them).
  - `coatings` maps faces (0 sides, 1 front, 2 back) to coating names from the design's coating file; `null` clears a face.
  - `{target:"object", id, type}` changes the type in place, keeping placement, reference, comment and material.
- **Fibres:** `{target:"fiber", op:"add", layout, count, pitchUm, core, angular, detectorPixels, position}` adds the engine's fibre emitters or collectors under an anchor null frame.
  - A collector reports `detectors[].fiber.acceptedPower`: the power inside the core and the NA, after reflection at the end face.
  - The end face looks along the anchor's +z. A fibre receiving light that travels in +z needs a 180° tilt about x.
  - `describe` lists bundles under `fibers` (anchor and core object ids). `{op:"set", id: anchor}` moves or re-specifies a bundle; `{op:"remove"}` deletes it.
- **Catalogue parts:** `{target:"component", op:"add", component, position, flip, coating, clearRadius}` places the output of `component` (a vendor or stock part) as SLEN/EVAS objects under an anchor null frame.
- **Mounts:** `{target:"mount", id, mount:{outerDiameter, bore, length, offset}}` (mm), or `mount` in a component edit, puts a mount tube around the local z axis of a part's anchor, a fibre anchor or a lens object. `offset` is the mount's front face along that axis (negative: behind the frame, as for a fibre ferrule). `objects` lists further objects the mount holds, for example the second element of a doublet built from two lens objects.
  - **Where the numbers come from:** you supply them, for example from the vendor's drawing of a catalogue mount, or for a custom housing the lens diameter plus twice the wall thickness, with the bore at the retaining lip.
  - **What it does:** the mount counts in `inspect` envelope and boxOverlaps, `layout` (dashed), the placements table and the layout limits below. The group's lens objects get apertures no larger than the bore radius.
  - **What it does not do:** the engine's polygon objects must be convex, so a tube is not a traced object. Light outside the bore is not focused (the lens stops at the bore), but it is not absorbed either. `layout` reports `mountCrossings`: the drawn rays per source that pass through a mount wall. Check whether those rays matter, for example whether any of them reach your detector or fibre.
- **Anchors move groups.** A placed part and a fibre bundle hang from their anchor (their objects reference it), so the anchor's `position.N` moves the whole group. Use it as an optimisation variable, a tolerance, or a compensator; for example, re-align a collection fibre in `tolerance` with `compensators:[{target:"object", id: <fibre anchor>, property:"position.0", min, max}]`. For your own groups, add an `NSC_NULL` and set the group's objects' `reference` to it.
- **Fibre coupling:** `objective:{metric:"fiberPower", detector: <core object>}` maximises the accepted power (W).
- **Coatings by value:** `{target:"coating", op:"add", name, reflectance, transmittance?}` defines a coating with constant reflectance and transmittance (s and p, all angles and wavelengths; the rest is absorbed), for example an AR coating with R = 0.5 % before a real coating is chosen. Assign it with an object edit's `coatings`. The engine has no ideal `I.xx` coatings. Beyond the critical angle such a coating transmits nothing and reflects what it does not absorb (reflectance plus transmittance).
- **Variables by name:** `property:"parameter.Front radius"` works as well as `"parameter.1"`.
- **Pictures:** `layout {design, axes:["z","x"], rays:{sources, seed}, window:{across, up}}` returns `svg`: the engine's outlines and traced rays on the plane you name, parts labelled with their ids. Use it to check a layout and to show it to the user.
- **Size and collisions:** `inspect` returns:
  - `envelope`: the box around all drawn objects and mounts (lenses at their clear aperture; sources are not included);
  - `boxOverlaps`: solids and mounts whose boxes, each aligned with its own part, intersect by more than 1 µm. Parts of one group (a placed part and its mount, a fibre bundle) are not compared. Cemented or nested parts outside a group overlap by design; any other overlap may be a collision.
- **Layout limits in searches:** `constraints:{maxEnvelope:[x, y, z], noNewOverlaps:true}` (mm; `null` for no limit on an axis) make NSC candidates that are too large, or that create an overlap the baseline did not have, infeasible before they are traced. Each candidate costs one extra engine audit (about 0.2 s on a 37-object design).
- **For CAD:** `export {format:"placements"}` gives a CSV of every object and mount in global coordinates (mm): origin, local z and x axes, main dimensions.
- **Overview:** `report` on an NSC design adds the envelope, overlaps, fibres, mounts and, for several sources, what each source alone delivers to every detector.

**Rays the engine cannot resolve** stop on their own; the trace continues. Examples: a ray grazing a rim, a ray touching coincident solids, or a sampled coating response used outside its data.
- Their power is `metrics.unresolvedPower`, and `unresolved` lists the first events (position, reason).
- A warning says how much power was lost.
- Searches reject a candidate that loses more than 0.1 % of the input power this way.
- The reference backend (`backend:"reference"`) still rejects the whole trace.

**Engine limits.** Know these before designing; the engine refuses such parts with a message and never approximates them.
- Lens objects (SLEN, EVAS) take one aperture radius: front clear = front edge = rear clear = rear edge.
- Aspheric lens objects must be convex over the clear aperture; a smaller clear aperture often passes.
- A fibre collector needs a transparent medium (air) in front of its end face. Every ray reaching a face buried in glass stops there.
- Sampled coating responses (for example vendor dichroic data) cover only the glasses and directions they were calibrated for. Thin-film coatings from the coating file have no such limit.
- Detectors have no angle filter: use a fibre collector's NA (`fiberPower`) for angular acceptance.
- Plain `.zmx` export cannot carry fibre bundles; save native.

**Speed:**
- **Keep one session.** It keeps the last four prepared scenes, and every reuse gives results equal to a fresh preparation (`preparation` in the trace result says which path ran):
  - the same design with another seed or other ray counts skips scene preparation (`"source-update"` or `"cached-scene"`);
  - moving objects patches the scene (`"translation-patch"`), also when the seed or ray counts change at the same time. Changes other than object positions (a tilt, a parameter, a material) need a full preparation.
- Put all edits of one candidate in one `edit` list, and score many candidates in one `evaluate` call.
- Leave `full` off unless you need ray paths or detector grids.
- Find the ray count an answer needs by comparing two seeds. Do not lower ray counts or detector resolution below that to save time.

<!-- section: raman -->
## Raman on your own design

1. Check `status.ramanAvailable` (MCP `owb_status`). If false, build with `bash scripts/build-native-addon.sh` from `headless`, enable the compiled backend and restart the session.
2. Use `describe` (MCP `owb_describe`) and read `ramanSetup`. Check `needs`, `sources`, `detectors` and `glassObjects`. The pump must be monochromatic. Only unique choices are automatic. With multiple lasers or receivers, set `options.source` to one ID and `options.detectors` to an array of detector or collector-core IDs. The measurement sums the selected receivers. Use `inspect` to check placement and compatibility.
3. Run `raman` with the saved sample, or supply `preset` and `sample` for one run. Replace the example origin below with the actual front centre in **world mm**. The normal points into the sample. Leave an air gap to nearby optics. Keep the real pump and remove mock emitters. Ordinary `trace` excludes the sample.

```json
{
  "preset": "oral",
  "sample": {"origin": [0, 0, 1], "normal": [0, 0, 1]},
  "options": {"method": "combined", "rays": 20000, "grid": 32, "seed": 42},
  "summary": true
}
```

Pass this JSON to `owb_raman` with `designId`, to `wb.execute({operation:"raman", design, ...settings})`, or save it and run `node bin/owb.mjs raman design.optics.json --spec raman-settings.json`. Studio's **Save settings** exports the same fields. `summary:true` skips maps, paths and histogram arrays. Omit it for maps, then add `options.paths:true` for example rays.

- Sample presets are `oral`, `adipose`, `glandular`, `colon`, `skin`, `silicon`, `diamond` and `custom`. `catalog.ramanSamples` contains the full editable data. Use `edit` with `{target:"raman", preset, sample}` to keep a sample on the new design. Export native `.optics.json`. Changing only the preset preserves placement and width.
- Read `warnings`, `unit` and `pumpNm`. For each of `adjoint` and `forward`, `detected` is the collected sample signal, `efficiency` is detected/generated, `elasticPower` is collected laser power in W, and `peaks` gives line results. Report sampling errors. A zero estimate with a null error is unresolved. Built-in strengths are relative. `forward.fiber.coupling` is conditional on reaching the core face.
- Use `options.glass:true` with combined or adjoint for bulk background per glass element. `detectedPerCoefficient` is in W·mm. Absolute watts require a measured coefficient in mm⁻¹. For paired insertion loss set `options.compareWithout` to a standalone plate or lens ID from this design.
- For scans use `method:"adjoint"` and a fixed seed. With a saved sample, `objective.metric:"ramanSignal"` supports search and tolerance. Put `source`, `detectors`, `grid` and optional `depthMm` on the objective, `rays` and `seed` in `options`. Check the winner with combined transport, more histories, a finer grid and independent seeds.

<!-- section: objectives -->
## Objectives and how to read them

**Sequential `rms`:** polychromatic RMS spot radius about each field's centroid.
- Equal-weight hexapolar sampling (the default, matching the website) is biased high: +5–18% at 8 rings.
- Use `pupilSampling:"gaussian"`, which converges with about 72 rays per wavelength; `report` shows both.

**NSC `detectorRms` / `detectorPower`** come from the detector pixel grid.
- If `rmsInPixels` < 2, the RMS is resolution-limited; refine the detector first.

**NSC `ramanSignal`** maximizes collected Stokes signal with adjoint transport. Choose `objective.source` and `objective.detector` if ambiguous. Use `objective.depthMm` to integrate from the front surface to a target depth and `objective.maxElasticPower` to cap pump return in W. Set `options.rays` and `options.seed`, verify over multiple seeds and a finer grid, and check the winner with combined transport.

**NSC `fiberPower`** is the power a fibre collector accepts: inside the core and its NA, after end-face reflection. In `tolerance`, power objectives (`fiberPower`, `detectorPower`) have no throughput floor: the lost power is the result. A perturbation that loses all the signal is a failed trial.

**Feasibility.** A candidate that loses light relative to the baseline (any field or wavelength) is infeasible by default. Do not set `minThroughput` just to make a smaller spot win. With `pupilSampling: "gaussian"` sequential throughput is the transmitted share of the pupil area; with the default hexapolar sampling it is a ray count whose outer ring sits on the pupil edge, so an edge clip removes the whole ring (22 % at 8 rings). `detectorPower` and `fiberPower` with `goal: "min"` have a default floor of 0, since the lost light is the objective. A report's `engineFailures`, and `monteCarlo.notEvaluated` in `tolerance`, count candidates the engine could not evaluate (time limit, crash or internal error): they are not verdicts on the design.

**Wavefront** (`objective.metric:"wavefront"`, the `wavefront` and `mtf` operations): RMS wavefront error in waves at each wavelength, referenced to a sphere centred on that wavelength's chief ray (radius to the paraxial exit pupil); `reference:"centroid"` (default) also removes tilt. Lateral colour is not part of it: keep checking it with the spot metric. Strehl is the pupil integral and is reported only up to 0.35 waves RMS (0.1 inside searches); polychromatic MTF is a weight-averaged upper bound.

**Transmission** (the `transmission` operation, sequential): use it to see how much light reaches the image and where it is lost: Fresnel or coating losses at each surface, glass absorption and vignetting, per field and wavelength. Set coatings with a surface edit (`coating`), defined by value or by a COATING.DAT name. It does not include ghost or multiple reflections, scattering, polarizers or a polarized source, and it is not an objective for `optimize` or `tolerance`. Read `warnings`: an unreadable coating counts as uncoated and a glass without absorption data as fully transparent.

**Bounds.** Check whether the optimum sits on a variable bound or a constraint; if so, say so rather than calling it converged.

<!-- section: pitfalls -->
## Pitfalls

- **Paraxial ray aiming does not follow a decentred stop.** Tolerancing warns about this; use `system.aiming:"robust"` when the stop moves with an element. Robust aiming is slower.
- **`BK7` is the only glass alias.** It resolves to `N-BK7`, with a warning in every result that used it. Any other name resolves only to the glass named in the listed catalogues: a near-equivalent from another maker or with another prefix (`BAF10` for `N-BAF10`) is refused, never substituted.
- **The `doublet` preset has an impossible edge thickness** at its declared 12.5 mm semi-diameter. `report` flags this.
- **Multi-start helps only on multimodal problems.** Give each start enough budget to converge.
- **Imported .zmx designs with unrecognised records stay blocked** (`PHYSICS_REJECTED`, `details.issues`). This is deliberate; use `component` to take just the optics.
- **Coatings are not modelled in sequential tracing,** and sequential ray fractions are not radiometric throughput.
- **Sequential surface types:** `STANDARD`, `EVENASPH`, `ODDASPHE`, `COORDBRK`, and since 0.17.0 `TOROIDAL` (cylinders and toroids), `BICONICX` and `PARAXIAL` (an ideal lens). Their extra numbers are edits and variables: `radiusX`/`curvatureX` (toroidal radius of rotation or biconic x radius, 0 = infinite), `conicX`, `focalLength`. EFL, BFL, f-number and solves use the y section. `mtf` scales x and y by their own f-numbers and refuses a system with no focus on one axis; the PSF is refused when x and y differ. Through a `PARAXIAL` surface spots, first order and transmission are exact, but `wavefront`, `mtf`, `diffraction` and the wavefront metric are refused. Toroidal Zernike terms and a toroidal y² term (parameter 2) are refused. Since 0.18.0 `IRREGULA` (Irregular): a standard shape with decentre, tilt about x then y (around its own vertex; later surfaces stay put) and Zs, Za, Zc terms normalised to the semi-diameter, which must be set. Names: `decenterX`, `decenterY`, `tiltX`, `tiltY`, `irregularSpherical`, `irregularAstigmatism`, `irregularComa`, `irregularAngle`; setting one, or `decenter`, `wedge`, `tir` or `irregularity`, on a `STANDARD` surface makes it `IRREGULA`.
- **Not traced by this engine:** GRIN, binary-optic and Q-type surfaces, aspheres with an r² term, and glasses whose catalogue reference temperature is not 20 °C (no thermal index correction). Such parts and designs are refused with a message naming the cause; they are not approximated.
- **Stock parts are static:** curvature solves, pickups and variable flags in vendor files are dropped and the saved values kept (they are the part's geometry). In your own design (`load`) they are refused: they would stop acting during optimisation.
- **An uncoated NSC mirror is aluminium, not ideal.** A `MIRROR` object without a coating reflects 94.6 % at normal incidence (bulk aluminium, as in a polarization ray trace) and absorbs the rest; the trace warns. Give a mirror its real reflectance with `{target:"coating", op:"add", name, reflectance}` and the object's `coatings`; reflectance 1 is an ideal mirror.
- **A detector must not lie on a traced surface.** In the plane of a face (a block face, a flat lens face, a mirror) it would record nothing, so the layout is rejected and the parts named. Put it at least 1e-3 mm in front of the face (light arriving) or behind it (light leaving). The same holds for two overlapping detectors in one plane and for a detector in a source's emitting plane.
- **Floating apertures clip where the semi-diameter is fixed.** A `FLAP` record on a surface with a fixed semi-diameter is read as a circular aperture there: a beam that overfills the lens loses its outer rays. On an automatic semi-diameter a source tool never clips, and neither does the import. The aperture does not follow later semi-diameter edits.
- **Wavefront and MTF need a straight axis.** `wavefront`, `mtf` and the wavefront objective refuse a folded system (a rotated image frame, or a mirror tilted by more than 5°); spot metrics work for folded systems. `mtf` curves are tangential and sagittal relative to the field direction; for a system that is not rotationally symmetric an `orientation` note says they are along image y and x.
- **Robust aiming says when it cannot aim a ray** ("ray aiming did not converge for N of M pupil rays"): those rays count as lost but are not aperture vignetting.
- **Independent simulator:** OpticSIM does not claim numerical equivalence to any external proprietary solver. Documented engine changes are tracked in `SOURCE_MANIFEST.json`.

<!-- section: errors -->
## Errors

| Code | Meaning | What to do |
|---|---|---|
| `INVALID_*` | The request does not match the schema. | Read `details`, then fix and resend. |
| `INFEASIBLE_BASELINE` | The starting design breaks a constraint or the throughput floor. | Fix the design, or explore with `evaluate`/`sweep` first. |
| `PHYSICS_AUDIT_FAILED` / `PHYSICS_REJECTED` | The engine refused the optics. | Read the message and `hint`: unresolved glass, unsupported record, failed intersection, unequal lens apertures. |
| `ENGINE_CRASHED` / `TIMEOUT` | The engine stopped. | Retryable: send the same request again. A search whose baseline is lost this way fails with this code; later candidates lost are listed under `engineFailures`. |
| `ENGINE_CLOSED` | The session or daemon was stopped. | Start it again and repeat the request. |
| `RESOURCE_LIMIT` | The MCP session holds 128 designs. | Export and release handles; a call at the limit is refused before it runs. |
| `UNKNOWN_HANDLE` | The MCP handle has expired. | Re-import, or use a handle from `owb_list`. |
