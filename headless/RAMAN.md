# Raman collection in Optical Workbench

Use the **Raman** panel to find out which parts of an illuminated sample contribute light to your detector. Keep the actual laser and collection optics in the design. Remove the old mock emitter or choose only the real laser in the panel. Every Stokes line starts inside the illuminated volume.

## Use your own design

The same Raman operation works on supported non-sequential (NSC) designs with a monochromatic pump and a detector or collection fibre. The design defines the excitation wavelength, return path and receiver acceptance. Use **Raman → + Add sample** in Studio or supply one settings object to the CLI, MCP or JavaScript API.

From `headless`, run `node bin/owb.mjs status` to check `ramanAvailable` and `node bin/owb.mjs describe design.optics.json` to inspect `ramanSetup`. Its `needs` list covers sample placement and source or receiver choices. Use `inspect` to check the optical model. Discovery alone cannot establish that the laser reaches the sample.

Save the following as `raman-settings.json`. Replace the front centre and inward normal with the sample placement in your own system. **Origin and width always use mm**, including in designs that use other length units.

```json
{
  "preset": "oral",
  "sample": {"origin": [0, 0, 1], "normal": [0, 0, 1]},
  "options": {"method": "combined", "rays": 20000, "grid": 32, "seed": 42},
  "summary": true
}
```

```sh
node bin/owb.mjs raman design.optics.json --spec raman-settings.json
node bin/owb.mjs guide raman
```

- **CLI** accepts the whole settings object via `--spec`. For a saved sample, `--options` takes just the inner options object. `--rays`, `--seed` and `--summary` override the corresponding settings.
- **MCP** accepts `owb_raman({designId, ...settings})`. In **JavaScript**, use `await wb.execute({operation: 'raman', design, ...settings})`. See the [agent workflow](AGENT_GUIDE.md#raman-on-your-own-design).
- **Studio** exports this same request with **Save settings**. It includes the full sample and current simulation settings. It omits unambiguous source and receiver IDs. Review the placement and any explicit IDs before using it with different optics.
- **Choices** are automatic for a single source and single receiver. Otherwise set `options.source` and `options.detectors` using the IDs shown in `ramanSetup`. A list of receivers gives their total signal. Set `options.glass:true` to include glass background per unit conversion coefficient.
- **Persistence** is explicit. Passing `preset` or `sample` affects only that run. Use an `edit` with `{target:'raman', preset, sample}` to attach the sample for searches or future runs. Save the design as `.optics.json`. Changing to another preset keeps the previous position, normal and width unless overridden. The new material supplies the layer data and calibration.
- **Results** with `summary:true` include peaks, efficiency, layer contributions, uncertainty, warnings and any requested comparisons. Omit `summary` for maps and depth arrays. Templates give relative signal. Check `unit` and `warnings` before comparing designs.

## Try it in Studio

From `headless`, follow the [Python and Node setup](README.md#start), then build the native add-on and start Studio.

```sh
bash scripts/build-native-addon.sh
node bin/owb.mjs studio
```

1. Select **Raman** in a non-sequential design. Use **+ Add sample** or click the sample name. Place the front centre in world coordinates, point the normal into the sample and leave an air gap to the probe. For the lens example, try changing front Z from 65 to 42 mm and compare the peak excitation fluence rate.
2. Select a template and edit its layers, peaks and relative strengths. **Edit optical data as JSON** also accepts wavelength tables. **Apply sample** changes the design in one undo step. Save as `.optics.json`. ZMX export rejects a design with a sample because it cannot preserve the model.
3. Choose the laser, one receiver or **All receivers**, then **Run Raman**. Expand the bottom panel to inspect the spectrum, depth profile, layer fractions and maps. Hover over the maps for numerical values. **Peak CSV** exports line integrals, sampling errors, collection fractions and any forward fibre measurements. **Save results** includes the maps and paths.
4. In the layout, orange paths follow the excitation. Cyan paths show collected Stokes returns when available, or reverse launches in the adjoint view. Only a small sample of trajectories is drawn. The ordinary **Trace** and interactive optical preview omit sample transport. Use the Raman panel's **Elastic return** for the selected pump and sample.

**Start with Combined** to see two independent estimates. Use **Adjoint** for repeated probe edits and **Forward** to check the effect of spatial averaging, especially for a small focus or a narrow collection cone. Combined keeps the two numbers separate. Adding them would count the same light twice.

### Optional examples

Choose **File → Raman probe · fused silica objective** or append `?example=raman-silica` for the [refocused objective comparison](#fused-silica-objective).

Choose **File → Raman probe · 785 nm edge filter** or append `?example=raman-edge` to the Studio address for [a paired filter comparison](#785-nm-edge-filter). The result includes a separate glass Raman calculation for both lenses, the dichroic and the filter substrate.

Choose **File → Dichroic Raman probe · 785 nm** for [a shared excitation and collection lens with a fibre receiver](#shared-objective-and-dichroic). Append `?example=raman-dichroic` to the Studio address to load the design and run it automatically.

Use **File → Focused Raman collection · 785 nm** to start with a 50 mW laser, a singlet and a return detector. **File → Raman probe · 785 nm** uses a nearby 600 µm collection fibre with NA 0.5. Appending `?example=raman-focus` or `?example=raman` to the local Studio address opens and runs that example.

## Shared objective and dichroic

Open the [portable project](examples/raman-dichroic.optics.json) or choose the dichroic preset. Choose **Combined** and **Run Raman**. The preset starts with 100,000 histories per band, grid 48 and seed 42. The folded beam is easiest to see with Z horizontal and Y vertical.

| Object | Role in the traced path |
| --- | --- |
| 1 · Pump | A 50 mW, 785 nm collimated beam travels down the −Y axis from Y = 20 mm. |
| 3 · Dichroic | The coated face at 45° reflects the pump towards +Z. The Stokes return passes through the same face and the 1 mm N-BK7 substrate. |
| 2 · Shared objective | A 12 mm diameter N-BK7 singlet at Z = 12–16 mm focuses the pump near the sample surface and collects the return travelling towards −Z. |
| Oral mucosa | The front surface is at Z = 34.9 mm. The 18 mm wide phantom has a 0.30 mm epithelium and 3 mm stroma. Four lines originate along the pump paths in these layers. |
| 4 · Fibre coupler | A 10 mm diameter N-BK7 singlet at Z = −13.8 to −10 mm focuses the transmitted return. Its Y offset of −0.331 mm follows the beam displacement through the tilted plate. |
| 5 · Anchor | Place the fibre at (0, −0.331, −29.2) mm. Its face looks towards +Z. Edit this object's Y and Z to test decentring and focus. |
| 6 · Receiver | The circular 600 µm core has NA 0.22 and index 1.457. The entrance model includes Fresnel loss and the angular acceptance cone. |

**Collected** is the Stokes power accepted by the selected receivers divided by all Stokes power generated in the sample. This includes sample escape, optical throughput, spatial overlap with the core, angular acceptance and facet losses. Combined displays the adjoint estimate first. **Core coupling** is conditional on reaching the front of the core. It divides accepted power by incident power within the circular face. These two fractions have different denominators. Do not multiply them. The **Fiber coupling** bar uses forward packets only. Its three shares are accepted power, transmitted power outside the NA and reflected power. Rear incidence is excluded. No fibre propagation or spectrometer is modelled.

Select **Collection** (5) or **Collection / core-1** (6) to change **Core diameter** and **Numerical aperture** in the inspector. Click **Run Raman** after changing the design or enable **Auto-update**. Use **Adjoint** for fast alignment and **Combined** to recheck the selected design and inspect the fibre losses.

### Reproduce the comparison

Run these commands from `headless`. The [run settings](examples/raman-dichroic-run.json) use a million histories per band, grid 64 and seed 73. The other three commands use adjoint transport with 100,000 histories per band, grid 48 and seed 42.

```sh
node bin/owb.mjs raman examples/raman-dichroic.optics.json --options examples/raman-dichroic-run.json --out combined.json
node bin/owb.mjs sweep examples/raman-dichroic.optics.json --spec examples/sweep-raman-fiber-y.json --out lateral.json
node bin/owb.mjs sweep examples/raman-dichroic.optics.json --spec examples/sweep-raman-fiber-z.json --out axial.json
node examples/compare-raman-fibers.mjs > fibers.csv
```

At the nominal settings the adjoint estimate was **0.06096%** of generated Stokes power, with a sampling standard error of 0.00008 percentage points. The independent forward result was **0.06039%** with a standard error of 0.00107 percentage points. The median detected origin was 0.477 mm deep. Of the forward Stokes power hitting the core, 67.68% coupled, 28.86% passed outside the NA and 3.46% reflected. Coupling had a sampling standard error of 0.79 percentage points.

| Raman shift (cm⁻¹) | Wavelength (nm) | Adjoint collection | Forward collection |
| ---: | ---: | ---: | ---: |
| 1003 | 852.09 | 0.06821% | 0.07178% |
| 1250 | 870.41 | 0.05760% | 0.05845% |
| 1450 | 885.83 | 0.06260% | 0.06149% |
| 1655 | 902.21 | 0.05993% | 0.05729% |

The sweeps move only the anchor. Each row gives the absolute position in mm in `parameterValue`, detected signal in `value` and the collected fraction in `throughput`. Moving the fibre 0.30 mm either way in Y reduced the signal by about one third. The axial sweep gave nearly identical results from −29.3 to −29.1 mm. The example uses −29.2 mm. At the nominal position, changing only NA to 0.30 raised collection to **0.08619%** adjoint and **0.08611%** forward in a second million-history run. This comparison assumes the downstream spectrometer can use the accepted light.

The embedded `RAMAN-LP.DAT` uses a synthetic long-pass table. It reflects 99% at 785 nm and transmits 98% at the four line centres. Its transition spans 795–815 nm. Both polarizations use the same curve at every angle. The audit reports its treatment of total internal reflection outside the table's applicability. The other glass faces use 0.5% reflectance. The baseline includes no extra laser rejection filter. **Elastic return** was about **13.6 µW** at the core with this splitter. Replace the assumed curves with measured coating data before assessing pump rejection. The phantom gives relative Raman intensities, so this run cannot establish a Raman-to-laser power ratio.

The API returns `efficiency` and `efficiencyStandardError` as fractions for each solver and peak. `fiberCores` identifies selected collector objects and their entrance data. When collectors are selected, `forward.fiber` and `forward.peaks[i].fiber` give `frontIncident`, `accepted`, `outsideNaTransmission`, `facetReflection`, `frontHits` and `coupling` across those cores. The integrated budget also includes `couplingStandardError`. Ordinary detectors contribute only to the overall receiver values. Ratios use weighted signal, independent of the number of paths drawn.

## 785 nm edge filter

Choose **File → Raman probe · 785 nm edge filter** to start with object 7 selected in **Compare without**. When opening [the filtered project](examples/raman-edge.optics.json) directly, select the edge filter under **Compare without** and enable **Glass Raman** to run the same comparison. The Raman panel traces two configurations with the same histories and unchanged alignment. Expand the comparison to see insertion loss by shift, the incidence angles of the collected rays and possible bypass. Select **Off** to run just the current design. The paired run also works with a standalone lens or block in another NSC design.

The 50 mW laser, objective, sample, dichroic, coupler and 600 µm, NA 0.22 fibre are unchanged. The returning beam travels towards −Z. After passing through the dichroic it encounters the coated face of a 12.5 mm diameter, 1.5 mm thick fused silica window at Z = −7.9 mm. The ideal AR exit is at −9.4 mm. The cylindrical rim absorbs light. This matters because side illumination can pump the glass without crossing the coated face.

The example uses a **representative filter**, with power transmission 10⁻⁶ at 785 nm and 94% from 791 nm through the simulated passband. These values use the normal-incidence limits for the [Koshin LPF785](https://www.koshin-kogaku.com/products/thin-film-filters/raman-filters/). We chose a compact substrate to fit the probe. Its geometry differs from the commercial assembly. The prescription includes [Malitson's fused silica dispersion](https://refractiveindex.info/?shelf=main&book=SiO2&page=Malitson) at 20 °C. All filter insertion loss is assigned to the entrance coating. The model reflects the rejected power and traces those reflections through the probe. It assumes lossless substrate propagation and linearly interpolates the edge. Both polarizations share the same angle-independent curve. Use measured s/p tables versus angle and wavelength, the actual laser spectrum, and measured stray light before predicting a hardware rejection floor.

### What reaches the fibre

Run either command from `headless` after building the add-on. The first uses [the full settings](examples/raman-edge-run.json), with maps and example rays. The second runs seeds 73, 121, 927 and 2026 on a 64-cell grid with a million histories per band per configuration and solver. It returns a compact JSON summary with each seed, per-line losses, optical responses and uncertainty.

```sh
node bin/owb.mjs raman examples/raman-edge.optics.json --options examples/raman-edge-run.json --out edge.json
node examples/compare-raman-edge.mjs > edge-summary.json
```

| Quantity at the selected core | Without edge | With edge |
| --- | ---: | ---: |
| Accepted elastic light at 785 nm | 13.70 µW | 13.70 pW |
| Accepted sample Raman (a.u.) | 6.784 × 10⁻⁴ | 6.383 × 10⁻⁴ |
| Fraction of generated sample Raman collected | 0.06091% | 0.05731% |

The four-seed adjoint mean gives **60.00 dB** additional pump rejection and **5.91% ± 0.03 percentage points** loss of detected sample Raman. The independent forward loss estimate is **6.41% ± 0.48 percentage points**. The errors are one sampling standard error of the mean. They exclude calibration, modelling and spatial discretization errors. The absolute laser powers can be compared with each other. Absolute sample-to-laser and sample-to-glass ratios need calibrated sample strengths.

| Sample shift (cm⁻¹) | Centre (nm) | Adjoint signal loss | SE (percentage points) |
| ---: | ---: | ---: | ---: |
| 1003 | 852.09 | 6.00% | 0.07 |
| 1250 | 870.41 | 5.91% | 0.05 |
| 1450 | 885.83 | 5.93% | 0.06 |
| 1655 | 902.21 | 5.84% | 0.06 |

The comparison computes `10 log10(P_without / P_with)` for elastic rejection and `1 − S_with / S_without` for the integrated sample signal. `insertion.adjoint` and `insertion.forward` include both powers, the ratios and paired delete-one-batch uncertainties. An unresolved power gives a null ratio. At seed 73, 95% of accepted laser power encountered the optic within 0.25° of normal and 95% of forward sample Stokes power within 1.05°. Neither run found accepted light bypassing the optic. The angle statistics in `laserIncidence` and `forward.stokesIncidence` use the first encounter with that optic, weighted by final accepted power, in 0.05° bins. A separate perfectly blocking control resolved no residual laser at the fibre.

A conventional random draw almost never transmits an OD6 ray. The Raman solver splits qualifying pump encounters at reflective coated interfaces with nonzero transmission up to 2% for both polarizations. The two paths receive their actual polarized powers. Splitting stops after four events along any branch, bounding the tree at 16 leaves. Later encounters use the usual weighted roulette. Each tree stays in its original statistical batch. The optical depth limit still applies to the whole path. `pumpSplits` counts extra branches.

## Glass Raman background

[Glass within an objective can contribute broad Raman bands](https://onlinelibrary.wiley.com/doi/10.1002/anie.202219047). The pump traverses the shared objective on every excitation pass. The long-pass filter transmits Stokes light from that objective almost as well as light generated in the tissue. The coupler benefits far more because the filter removes its excitation.

Enable **Glass Raman** in **Adjoint** or **Combined** mode. Choose a shift in **Glass Raman background**. The standard calculation samples all tissue lines and adds [BK7 reference positions](https://www.sciencedirect.com/science/article/pii/S2211379721000024) near 501, 632 and 1080 cm⁻¹ and the [main fused silica band](https://www.horiba.com/fileadmin/uploads/Scientific/Documents/Raman/glass01.pdf) near 440 cm⁻¹ when those materials are present. These are useful probe wavelengths. Actual broad-band shapes and intensities depend on the glass. The response at any one shift represents the optical collection sensitivity for that band.

| Optical solid | Shift (cm⁻¹) | Without edge (W·mm) | With edge (W·mm) |
| --- | ---: | ---: | ---: |
| Shared N-BK7 objective | 1080 | 5.926 × 10⁻⁶ | 5.592 × 10⁻⁶ |
| N-BK7 dichroic substrate | 1080 | 1.518 × 10⁻⁸ | 1.546 × 10⁻⁸ |
| N-BK7 fibre coupler | 1080 | 2.628 × 10⁻⁹ | 2.791 × 10⁻¹⁵ |
| Fused silica edge substrate | 440 | absent | 1.241 × 10⁻¹⁵ |

**The numbers are response coefficients.** Multiply `detectedPerCoefficient` in W·mm by the probability of converting a pump photon per mm, integrated over all directions and the chosen spectral bin. The product is collected watts. Use the same bin width for the measurement and model. The same calculation with `generatedPerCoefficient` gives total emitted watts. `pumpTrackWmm` is the integral of pump power along paths in the glass. `efficiency` is the fraction of that band's generated signal collected. Glass and tissue results stay separate. With a common coefficient for the three N-BK7 elements, the objective accounts for about 99.7% of the collected BK7 background at 1080 cm⁻¹. A slight increase in the dichroic response is possible because the reflective edge sends pump light back through the splitter.

Enter measured coefficients in the table for the current result. **Glass CSV** exports all bands and **Save results** includes these entries. A new simulation starts with empty coefficients. For repeatable calibration use `options.glass` as a list of objects with peaks. Omit `coefficient` to obtain only the response. This example uses a hypothetical coefficient to show the input units.

```json
{
  "method": "adjoint",
  "compareWithout": 7,
  "glass": [
    {"object": 2, "peaks": [{"shift": 1080, "coefficient": 1e-9}]},
    {"object": 3, "peaks": [{"shift": 1080}]},
    {"object": 4, "peaks": [{"shift": 1080}]}
  ]
}
```

The solver integrates attenuated pump and reciprocal tracks in a local 3D grid inside each optical solid. For each voxel it multiplies the pump track by the reverse track and the pump-to-Stokes wavelength ratio, then divides by 4πn² times the glass volume in that voxel. The surface correction samples the exact axial interval on an 8 × 8 transverse subgrid for curved elements. An analytic slab test verifies the internal solid angle, fibre transmission, Beer–Lambert attenuation and photon energy. In this example, refining the transverse grid from 32 to 64 cells changed the objective response at 1080 cm⁻¹ by less than 0.1% at 200,000 histories and seed 73.

Glass tracking is optional. It reuses the pump launch and existing reverse wavelengths, adds one reverse launch set per distinct extra shift and reuses the reverse grid between bands. The glass fields use a total of roughly 64 MiB or less across 16 batches, with lower transverse resolution for many elements. Read `glass.grid` for actual dimensions. Choose up to 16 homogeneous lenses, blocks and solid spheres with a maximum of 32 distinct sample and glass shifts combined. Use separated solids. The model assumes isotropic, unpolarized first-order emission. It excludes Raman generation in thin-film layers, adhesives, fibre propagation, fluorescence and non-geometric stray light.

### Isolate the optical background

Apply the [air blank edit](examples/raman-air-blank-edits.json) to a copy of the filtered example. It preserves the optics and four tissue shifts, replaces the layers by transparent index-matched air and sets all sample conversion coefficients to zero. A warning about no sample generation is expected. Read the glass response separately. This control is for the optics background. The laser return in an air blank can be too sparse to quantify rejection.

```sh
node bin/owb.mjs edit examples/raman-edge.optics.json --edits examples/raman-air-blank-edits.json --out blank.optics.json
node bin/owb.mjs raman blank.optics.json --options examples/raman-edge-run.json --rays 100000 --out blank.json
```

With seed 73 and grid 64 the objective response at 1080 cm⁻¹ was 5.13 × 10⁻⁶ W·mm in air, about 92% of the response with tissue present. Sample backscatter changes both the pump distribution and the return paths for glass emission. To isolate the effect of sample conversion while preserving scattering, keep the tissue layers and set only their strengths to zero.

## Fused silica objective

Open [the fused silica project](examples/raman-silica.optics.json) or choose **File → Raman probe · fused silica objective**. The design keeps the [filtered N-BK7 probe](examples/raman-edge.optics.json) as a separate control. Both use a 785 nm, 50 mW pump, the same oral sample, dichroic, long-pass edge, coupling lens and 600 µm core with NA 0.22. **Compare without** starts off for the silica preset. Keep the filter in both designs when comparing objectives.

The new objective uses the dimensions of [Edmund Optics 22-158](https://www.edmundoptics.com/p/9mm-dia-x-18mm-fl-nir-i-coated-uv-double-convex-lens/48189/), a 9 mm biconvex singlet with radii ±16.09 mm and 2.60 mm centre thickness. The trace uses its 8.1 mm clear aperture for both clear and edge diameters. It omits the bevel, unused rim and mount. The catalogue specifies 18 mm focal length at 587.6 nm. With [Malitson fused silica](https://refractiveindex.info/?shelf=main&book=SiO2&page=Malitson) at 785 nm, the calculated effective focal length is 18.20 mm. Both objectives use the same illustrative 0.5% surface reflectance. This model approximates the part with nominal geometry, lossless silica and the existing coating model. It has no measured melt or coating data for a particular lens.

### Alignment and results

The shared lens is object 2. Its Z is the front vertex on the dichroic side. Move it 3.423 mm toward the tissue. Place the fibre anchor, object 5, at (0, −0.331, −28.750) mm, 0.45 mm closer to the coupler. Rear vertex to tissue distance falls from 18.90 to 16.88 mm. The tissue surface stays at Z = 34.9 mm.

| Objective | Lens Z (mm) | Fibre Z (mm) | Pump RMS radius (µm) | Collected sample | Lens response at 1080 cm⁻¹ (10⁻⁶ W·mm) |
| --- | ---: | ---: | ---: | ---: | ---: |
| Original N-BK7 | 12.000 | −29.20 | 17.2 | 0.05731% | 5.592 |
| N-BK7 refocused at surface | 11.833 | −28.95 | 9.3 | 0.05701% | 5.536 |
| Silica, same shape and placement | 12.000 | −29.20 | 206.2 | 0.04100% | 6.102 |
| Silica, same shape refocused | 9.317 | −29.10 | 8.3 | 0.05079% | 6.031 |
| **Thinner silica refocused** | **15.423** | **−28.75** | **14.1** | **0.06622%** | **3.578** |

The sample collection gain is **15.6% relative** or 0.00891 percentage points. The adjoint standard errors on the original and thin-lens estimates are 0.000030 and 0.000034 percentage points. Independent forward tracing gave 0.05750% and 0.06576%, with standard errors of 0.00068 and 0.00085 percentage points. Among rays incident on the front of the core, coupling rose from 68.3% to 86.3%. Residual laser power changed from 13.70 to 13.83 pW. The gain held across all four sample lines, from 14.3% at 1250 cm⁻¹ to 17.3% at 1003 cm⁻¹.

**Why the lens shape matters.** Keeping the original ±20.5 mm radii and 4 mm thickness changes the effective focal length from 20.74 to 23.31 mm at 785 nm. Even after refocusing, that lens collects 11.4% less tissue Raman. The shorter, thinner optic shifts some sensitivity toward the surface. The median origin of the collected light moves from about 0.48 to 0.45 mm deep. Check these depth weights if the target is specifically stromal signal.

A separate size check compared two other silica prescriptions at 60,000 histories, grid 48 and seed 144. With the [6 mm lens](https://www.edmundoptics.com/p/6mm-dia-x-12mm-fl-nir-i-coated-uv-double-convex-lens/48186/) the response fell to 3.22 × 10⁻⁶ W·mm, but collection fell to 0.0522% and the pump radius grew to 33 µm. The [12 mm lens](https://www.edmundoptics.com/p/12mm-dia-x-20mm-fl-nir-i-coated-uv-double-convex-lens/48196/) collected 0.0588% with a 6.57 × 10⁻⁶ W·mm response. Both use the catalogue clear apertures with the same model assumptions as the 9 mm lens. The 9 mm version gave the highest sample collection of the three.

**Lens background depends on the material.** The last column gives the detected response per unit conversion probability in the same bin, at 857.7 nm. Its sampling standard error is about 0.002 × 10⁻⁶ W·mm for the thin lens. Multiplying it by the glass's measured photon conversion coefficient in mm⁻¹ gives watts. The thin objective reduces the integrated pump track from 0.201 to 0.125 W·mm. It collects a slightly larger fraction of its own emission. The resulting response falls by 36% versus the original and by 41% versus the refocused thick silica objective. The latter comparison uses the same glass in both lenses.

Let `q` be the fused silica to N-BK7 conversion ratio at 1080 cm⁻¹. The thin lens contributes **0.640 × q** times the original objective background. It breaks even at **q ≈ 1.56**. Equal conversion gives 36% less background and half the conversion gives 68% less. The same-shape refocused silica lens contributes **1.078 × q**, requiring q below about 0.927 to improve on N-BK7. These comparisons concern the objective alone. A band position or refractive index cannot determine q. [Fitzgerald et al., Fig. 3](https://pmc.ncbi.nlm.nih.gov/articles/PMC12717308/#fig3) found substantially weaker fingerprint background from fused silica at 785 nm in a different probe. Its combined emission spectrum and geometry do not give a per-mm Raman coefficient for these lenses. Assess the silica band near 440 cm⁻¹ separately. A ratio in one spectral bin cannot represent the whole spectrum.

### Verify with a blank

Measure each assembled probe in air at the same incident power, exposure, focus settings for that probe and spectral bin width. Remove dark counts, other optics' contributions and any fluorescence before estimating an objective Raman ratio. Run the [air blank](#isolate-the-optical-background) with the two projects at their respective positions. At 1080 cm⁻¹, grid 64, 200,000 histories and seed 73, the original and thin objective responses in air are 5.127 × 10⁻⁶ and 3.254 × 10⁻⁶ W·mm. Divide the measured thin/original blank ratio by 0.635 to estimate q. The modelled tissue-present ratio is then about 1.008 times that **blank ratio**. This assumes unchanged lens properties, the modelled sample and the same detection path. Use the same procedure per shift. Measure the tissue signal separately for absolute signal-to-background power.

### Reproduce the objective comparison

```sh
node examples/compare-raman-objectives.mjs --quick > preview.json
node examples/compare-raman-objectives.mjs > objectives.json
node bin/owb.mjs tolerance examples/raman-silica.optics.json --spec examples/tolerance-raman-silica.json --out tolerances.json
```

The [comparison](examples/compare-raman-objectives.mjs) uses a common shift order and matched seeds. The preview runs 50,000 histories per band on a 48-cell grid with one seed. The full run uses 1,000,000 histories per band, grid 64 and seeds 73, 121, 927 and 2026. **Collected sample** is the adjoint estimate of accepted over generated sample Stokes power. The comparison also returns the pump spot, the independent forward estimate, conditional core coupling, laser power, depth, per-band responses and sampling errors. The local search first minimized pump RMS radius at the tissue surface with a temporary detector, then swept fibre Z for the highest total detected tissue signal. It used seed 42, coarse 0.25 mm steps, then 0.07 mm steps around each best position. Adjacent steps are close in signal. The reported settings are local choices.

A separate check with 500,000 rays showed 49.0 mW at the tissue plane in both cases. Reducing the detector pitch from 1.95 to 0.49 µm preserved the power and confirmed the refocused spots. The unadjusted silica swap needed the wider detector. Independent adjoint verification with seeds 308–311 and 90,000 histories per band confirmed the direction of the collection gain on grid 40 and again on grid 64 at seed 308.

The [alignment study](examples/tolerance-raman-silica.json) varies the two radii independently by ±0.5%, centre thickness by ±0.05 mm, and lens and fibre positions by ±0.025 mm in each transverse axis and ±0.1 mm axially. These are illustrative independent uniform deviations with no readjustment. All 64 trials exceeded the original detected sample signal at the same sampling (12,000 histories, grid 40, seed 42). The median was 0.000737 a.u. and 90% were at or above 0.000730 a.u., against a 0.000636 a.u. control. These figures describe sensitivity to the specified errors only. The test excludes material variation, tilt, the mount and other component errors.

The pump spot is more sensitive to axial placement than the integrated signal. In a separate test with 32 draws of the six objective errors, 28 spots were at least as small as the original 17.2 µm RMS radius. Allowing the lens Z to move between 15.10 and 15.75 mm restored all 32, with a median radius of 14.1 µm and 90th percentile of 14.2 µm. A forward check with 200,000 histories per band and seed 301 found no accepted sample Raman packets that missed the objective in either probe. It does not bound unmodelled stray light.

## Run from a script

```sh
node bin/owb.mjs raman examples/raman-focus.optics.json --rays 50000 --seed 42
node bin/owb.mjs create --preset raman-probe --out probe.optics.json
node bin/owb.mjs raman probe.optics.json --options settings.json
```

Here is a compact `settings.json` for a single collection core. Source and detector numbers are NSC object IDs from `describe`. A fibre bundle has a separate ID for each core. A bundle's anchor is a positioning reference.

```json
{
  "method": "combined",
  "source": 1,
  "detectors": [3],
  "depthMm": 0.30,
  "rays": 20000,
  "grid": 32,
  "seed": 42,
  "maps": false
}
```

The same request works through `owb_raman` on MCP and `operation: "raman"` in the JavaScript API and JSON-lines interface. Reuse the same Workbench across a scan.

```js
import {Workbench, createDesign, patchDesign} from './headless/index.mjs';

const wb = new Workbench();
try {
  const base = createDesign({preset: 'raman-focus'});
  for (const z of [62, 64, 65, 66, 68]) {
    const design = patchDesign(base, [
      {target: 'raman', preset: 'oral', sample: {origin: [0, 0, z]}},
    ]);
    const result = await wb.execute({
      operation: 'raman',
      design,
      options: {method: 'adjoint', rays: 50000, seed: 42, grid: 32, maps: false},
    });
    const {detected, standardError, medianDepth} = result.adjoint;
    console.log({z, detected, standardError, medianDepth, unit: result.unit});
  }
} finally {
  await wb.close();
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `method` | `combined` | `adjoint`, `forward` or both |
| `source`, `detectors` | Automatic if unique | One positive-power, monochromatic NSC two-angle source, including fibre emitters. One or more distinct detector or collector-core IDs. The result sums selected receivers. Other absorbing detectors still block light. |
| `rays` | 20,000 | 128 to 1,000,000 histories per launch population. Each solver traces its own pump. Adjoint traces this many reverse histories per line. Forward emits at most one packet per illuminated history per line. |
| `grid` | 32 | 8 to 64 cells across each lateral dimension. The depth grid assigns at least one bin to each layer and places bin edges at material boundaries. |
| `depthMm` | Entire sample | Integrate the target signal from the front surface to this depth. All layers remain active. |
| `seed` | 42 | Unsigned 32-bit integer. Use the same seed for paired comparisons, then repeat with different seeds. |
| `maps`, `paths` | `true`, `false` | Return projected grids and a bounded set of representative trajectories. Disable both for scans. |
| `maxDepth` | 256 | Maximum external optical steps, 1 to 1,000. A separate safety limit applies to transport in the sample. |

## Samples, optical properties and units

`catalog().ramanSamples` returns complete editable samples. A `target: 'raman'` edit replaces the named top-level properties. Supply whole arrays to change `layers` or `peaks`. Use `op: 'remove'` to detach the sample. Each system holds one square stack with 1–8 layers and 1–16 distinct positive Stokes shifts. Layers are ordered along the inward normal.

| Field | Convention |
| --- | --- |
| `origin`, `normal`, `width` | Front centre XYZ in mm, nonzero inward XYZ direction, full square width in mm. Sample distances always use mm. |
| `peaks` | Each line has `shift` and `fwhm` in cm⁻¹. A 785 nm pump and 1003 cm⁻¹ shift give a Stokes wavelength of 852.09 nm. |
| `thickness`, `n` | Layer thickness in mm and real refractive index. |
| `muA`, `muSp`, `g` | Absorption and reduced scattering in mm⁻¹, and Henyey–Greenstein anisotropy. Convert inverse centimetres to inverse millimetres by dividing by 10. |
| `power` | Scattering exponent b. For a scalar `muSp` the model uses μs′(λ) = μs′(785) × (785 / λ)ᵇ and μs = μs′ / (1 − g), with λ in nm. |
| `strengths` | One integrated photon conversion strength per peak, in peak order. Zero suppresses that line in the layer. |

Use numbers or increasing `[[wavelengthNm, value], …]` pairs for `n`, `muA`, `muSp` and `g`. Tables interpolate linearly and must cover the pump and all Stokes centres. Set `power` to zero when tabulating `muSp`. Optical design wavelengths remain in µm. Each Stokes wavelength in nm is `1 / (1 / pumpNm − shift / 10⁷)`. The normal optical audit resolves glasses and coatings at the required wavelengths on a temporary copy.

**The presets use relative line strengths.** Reported Stokes signal is in arbitrary units (a.u.). Use it to compare optical designs with the same sample and pump conditions. Cross-tissue brightness and absolute sensitivity require measured coefficients. To obtain modelled watts, supply explicit layers with `calibrated: true` at sample level and use measured, angle-integrated photon conversion probabilities per mm for every line and layer at the chosen excitation. The solver multiplies by the pump-to-Stokes wavelength ratio to account for photon energy. Keep conversion weak. A spectrum normalized to its tallest peak cannot establish absolute calibration.

## How the calculation works

Both solvers trace the pump through the system, so a change in focus changes the distribution of excitation inside the sample. They integrate Beer–Lambert attenuation along each segment, sample elastic scattering, and treat layer boundaries with refraction and Fresnel reflection. Light can leave the sample, pass through optics and return. The model follows the excitation and detection weighting used in [depth-dependent Raman probe simulations](https://pmc.ncbi.nlm.nih.gov/articles/PMC3047358/) and the [forward–adjoint Monte Carlo approach](https://pubmed.ncbi.nlm.nih.gov/18259512/).

- **Forward** draws a birth point along the continuous pump path with probability proportional to the attenuated path length. It launches an isotropic, unpolarized packet at each active line with the appropriate weight. This avoids waiting for rare spontaneous events. Transport and collection use continuous coordinates. The grid only bins the displayed results.
- **Adjoint** deposits pump path length and separately propagates rays from the selected receiver apertures at each Stokes wavelength. The launch samples the projected solid angle and accounts for fibre NA and facet transmission. The local collection weight is the reverse weighted path length divided by `4π n² V`, where V is voxel volume and n is the local Stokes index. Multiplying it by locally generated light gives the detected contribution. A remote probe also uses importance sampling over nested angular cones, retaining the full angular range and correcting the weights.
- **Combined** computes both estimates with independent random streams. The comparison reports their difference divided by the combined sampling error. Disagreement can indicate inadequate histories, spatial averaging or inconsistent reverse coating data.

The spectrum uses a Gaussian display profile for each line. Every curve is normalized independently. Read **Stokes peaks** for actual line integrals. Spectrally sharp filters act at the line centres. The display width does not broaden the wavelengths traced through the optics.

Each solver reports `generated`, `detected`, `efficiency`, `target`, `peaks`, `layers`, `depth`, `medianDepth` and `depth90`. The last two are interpolated percentiles of **detected photon origins** in mm. `elasticPower` is collected light at the original pump wavelength in W, including specular and diffuse return. A nonabsorbing detector can count repeated crossings. A zero estimate with a null standard error means no signal was resolved.

Maps are flattened by depth row then local X. The grid uses finer lateral spacing near the local axis for samples wider than 4 mm. Centre the sample on the intended measurement area. `grid.xEdges` gives the shared X and Y boundaries and `grid.zEdges` gives the depth boundaries. Studio can show the full sample or magnify the central region without retracing. `maps.excitation` is fluence rate averaged along Y in W/mm². `maps.collection` averages collection over Y and peaks. `maps.origin` sums the detected contributions over Y and peaks. Studio divides the last map by each displayed X–depth cell area and uses a separate logarithmic scale for each image. The combined view uses the adjoint maps and layer totals.

## Performance and checks

Use `ramanSignal` in **Optimise** or **Tolerance**. The metric maximizes the adjoint signal integrated over peaks and the selected depth. For the probe example, a search can move the fibre anchor using this specification.

```json
{
  "objective": {"metric":"ramanSignal", "source":1, "detector":3, "depthMm":0.3, "grid":24, "maxElasticPower":0.001},
  "options": {"rays":10000, "seed":42},
  "variables": [{"target":"object", "id":2, "property":"position.0", "min":0.24, "max":0.9}],
  "maxEvaluations":16,
  "verify":{"seeds":4, "rayMultiplier":4}
}
```

For a bundle, replace `detector` with `detectors: [3, 4, …]` to optimize their combined signal in one run. The optional elastic limit is in watts. It applies to the estimate and carries sampling uncertainty, so check the margin. `minThroughput` sets a floor on collected/generated Stokes signal over all depths, with zero as the default. Verification repeats seeds and compares a finer sample grid when possible. Check the winning design in Combined mode.

- Start with 10,000–20,000 histories and grid 24 or 32. Increase histories to reduce sampling noise. Increase grid resolution separately to assess spatial bias. A tighter focus may require smaller voxels. Forward gives a check without voxel averaging.
- Standard errors use 16 independent batches and a delete-one-batch jackknife including pump and receiver variation. They exclude grid bias and uncertainty in optical constants and Raman coefficients. Check per-peak errors. Few accepted forward packets can give unreliable error estimates.
- Native workers reuse the prepared optics and share the pump field across all lines within an adjoint run. The same reverse buffers are reused for successive lines. Runtime grows roughly with history count and peak count. Doubling grid resolution roughly octuples grid storage. Batch reduction order is fixed across thread counts.
- Run `node bench/raman.mjs` to compare startup, warm median times and sampling errors on the 785 nm probe. Run `node --test tests/raman.test.mjs tests/reference.test.mjs` for independent aperture, absorption, fibre, filter, convergence and reproducibility checks. The add-on must be built and enabled. A missing add-on returns `ENGINE_UNAVAILABLE` for Raman requests.

### Example measurements

On an Apple M4 with Node 24.13.0 and the native build based on `917ca04` plus this change, the four-line 12 mm oral probe took the following median engine times across five warm runs. The benchmark includes maps and paths with 20,000 histories, grid 32 and seed 42. The first combined call took 1.86 s at ten threads, including engine startup. Actual times depend on the scene and machine.

| Threads | Forward | Adjoint | Combined |
| ---: | ---: | ---: | ---: |
| 1 | 457 ms | 776 ms | 1,237 ms |
| 4 | 139 ms | 238 ms | 379 ms |
| 10 | 95 ms | 155 ms | 250 ms |

For that seed the relative standard error of the integrated signal was 0.50% for adjoint and 7.52% for forward. The independent forward estimate is useful for checking the overlap model. Its precision depends strongly on the receiver aperture.

Run `node bench/raman.mjs --convergence` to repeat the following check. Both solvers used 200,000 histories at seed 42. The signal columns use grid 64 and arbitrary units. The last two columns give the absolute relative change in the adjoint estimate on refining grid 32 to 64 and then increasing the width by 50% at grid 64.

| Example | Width | Adjoint | Forward | Median depth | Grid change | Width change |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Collection fibre | 12 mm | 0.002113 | 0.002131 | 0.566 mm | 0.34% | 0.06% |
| Focused singlet | 20 mm | 0.003679 | 0.003677 | 0.883 mm | 0.22% | 0.60% |
| Dichroic and fibre | 18 mm | 0.0006774 | 0.0006916 | 0.477 mm | 0.68% | 0.02% |

These checks measure numerical agreement for three specific models. Predicting absolute counts requires calibrated sample and instrument data.

## Scope and sample provenance

This is first-order spontaneous Stokes transport in geometric optics. It assumes weak conversion, reciprocal optics, isotropic emission and depolarization at a bulk scattering event. It omits laser depletion by Raman conversion, diffraction at the focus, coherent or stimulated effects, crystal orientation and Raman tensors, fluorescence, spectrometer line spread, detector quantum efficiency and noise. Absorption in a sample is a bulk coefficient. The sample interface uses a real index. Crystal line intensities are illustrative.

The stack has bare front and back faces in air and absorbing lateral edges. Avoid touching or overlapping surfaces. Placement checks conservatively reject overlapping solid bounds and unsupported free surfaces. GRIN rods are unsupported. The tissue templates start at 12 mm wide, the focused singlet uses 20 mm and the dichroic probe uses 18 mm. These choices limit side losses for these examples. If edge losses are significant, repeat with a wider sample and check convergence. The displayed edge count includes pump and Stokes histories. After 64 consecutive steps inside an optic, Russian roulette lets half the paths continue with double weight every 12 steps. This preserves expected power while limiting time spent on trapped rays. `internalRoulette` counts these terminations separately from the hard bounce limit. A truncated run needs a higher optical step limit.

The templates are engineering phantoms for optical design. Layer strengths and display widths are illustrative. Unspecified parameters are modelling assumptions, and tissue properties vary by site, preparation and wavelength.

| Template | Basis and assumptions |
| --- | --- |
| `oral` | Generic epithelial analogue. Thicknesses, indices, anisotropy and 785 nm coefficients follow [Table 1 of the ball-lens probe study](https://pmc.ncbi.nlm.nih.gov/articles/PMC3005180/). The scattering exponents use its 820 nm values. Absorption is held at the 785 nm value. [Oral spectra depend on anatomical site](https://pubmed.ncbi.nlm.nih.gov/30402700/). |
| `adipose` and `glandular` | Breast phantoms with reduced scattering fitted from 690 and 830 nm values in [Table 2 of this breast optics study](https://pmc.ncbi.nlm.nih.gov/articles/PMC4505695/). The line lists illustrate [breast spectral features](https://pmc.ncbi.nlm.nih.gov/articles/PMC7325464/). |
| `colon` | The three thicknesses and deeper-layer indices, anisotropies and scattering estimates use [Patel et al., Table I](https://openaccess.city.ac.uk/id/eprint/23812/8/Patel%20et%20al.%2C%202019%20-%20EMBC.pdf#page=3). Scattering is extrapolated from 880 nm. Absorption and mucosal properties are illustrative. See [colon Raman measurements](https://pmc.ncbi.nlm.nih.gov/articles/PMC5508839/). |
| `skin` | Three illustrative layers with dermal properties informed by [Raman probe sensitivity in scattering tissue](https://pmc.ncbi.nlm.nih.gov/articles/PMC3047358/). |
| `silicon` | Selected 400–1150 nm data from [Green 2008 via the CC0 refractiveindex.info database](https://raw.githubusercontent.com/polyanskiy/refractiveindex.info-database/master/database/data/main/Si/nk/Green-2008.yml), with bulk μa = 4πk / λ in mm⁻¹ when λ is in mm. The line is near [520.7 cm⁻¹](https://www.horiba.com/vnm/scientific/technologies/raman-imaging-and-spectroscopy/raman-image-gallery/nano-indented-silicon/). |
| `diamond` | Clear, high-index slab with the [room-temperature line near 1332 cm⁻¹](https://e6cvd.com/media/wysiwyg/pdf/Diamond_Handbook_2024.pdf#page=14). |
| `custom` | Clear single-layer starting point for your own optical data and peak list. |
