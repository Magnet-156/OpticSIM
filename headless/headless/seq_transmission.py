"""Sequential transmission (headless 0.16.0): radiometric losses along traced rays.

Executed in the runtime scope after bridge.py, the NSC modules and seq_merit.py.
The geometric trace is the one every other sequential analysis uses
(build_design, checked trace wrappers, valid_rays); nothing here changes the
prescription, the materials or the rays. Losses are computed afterwards from
the recorded ray data at each surface (global intersection points and
directions):

* Interfaces: polarization ray tracing with 3x3 matrices (Chipman's PRT
  convention, s = k_in x normal). Each surface acts on the field with the
  power-normalised amplitude coefficients from coatings.CoatingCatalog
  .amplitudes, the code the NSC tracer uses: bare Fresnel for an uncoated
  refracting surface, bulk aluminium (0.7 + 7i) for an uncoated mirror, or
  the named coating (a coating defined by value, or a readable COAT, TABLE or
  IDEAL section). Two orthogonal input polarizations are carried through the
  whole system and their powers averaged at the end, so the unpolarized
  result of a tilted plate is (Ts^2 + Tp^2)/2.
* Glass: Beer-Lambert over each ray's real path in the medium, from the AGF
  internal-transmittance rows of a catalogue glass (as NSC bulk absorption)
  or the extinction data of a built-in glass entry.

Single pass: ghost and multiple reflections are not followed.
"""

_TR_NOTE = (
    "Single pass: each ray is followed once along the sequential path. Light reflected at a "
    "surface is lost; ghost and multiple reflections are not followed, and scattering is not "
    "modelled. Unpolarized light: two orthogonal polarizations are carried through the system "
    "and averaged at the image. The geometric trace is unchanged."
)


def _tr_unit(v):
    return v / np.linalg.norm(v, axis=-1, keepdims=True)


def _tr_perpendicular(k):
    """A unit vector perpendicular to each direction in k."""
    helper = np.where(np.abs(k[:, :1]) < 0.9, [[1.0, 0.0, 0.0]], [[0.0, 1.0, 0.0]])
    return _tr_unit(np.cross(k, helper))


def _tr_normals(surface, points, wavelength):
    """Unit surface normals (global frame) at global points on an Optiland surface."""
    from optiland.rays import RealRays

    m = len(points)
    one, zero = np.ones(m), np.zeros(m)
    w = np.full(m, float(wavelength))
    rays = RealRays(
        points[:, 0].copy(), points[:, 1].copy(), points[:, 2].copy(), zero, zero, one, one, w
    )
    surface.geometry.localize(rays)
    nx, ny, nz = surface.geometry.surface_normal(rays)
    out = RealRays(
        np.asarray(rays.x, float),
        np.asarray(rays.y, float),
        np.asarray(rays.z, float),
        np.asarray(nx, float) * one,
        np.asarray(ny, float) * one,
        np.asarray(nz, float) * one,
        one,
        w,
    )
    surface.geometry.globalize(out)
    return _tr_unit(np.stack([np.asarray(out.L), np.asarray(out.M), np.asarray(out.N)], axis=-1))


def _tr_catalogues(d, payload, notes):
    primary = d["wavelengths"][d.get("primary", 0)]["value"]
    files = [
        (dep["name"], dep["text"])
        for dep in d.get("dependencies") or []
        if dep.get("kind") == "coatings"
    ] + [(f["name"], f["text"]) for f in payload.get("coatingFiles") or []]
    catalogues = []
    for name, text in files:
        try:
            catalogues.append(
                (name, CoatingCatalog(text, allow_known_swp_repair=True, primary_um=primary))
            )
        except ValueError as exc:
            notes.append(f"Coating file {name} could not be read: {exc}")
    return catalogues


def _tr_resolve_coating(name, catalogues, where, notes):
    """(catalogue, name) for a readable coating, or None with a warning."""
    key = name.upper().removesuffix(".ZEC")
    for file, cat in catalogues:
        if key in cat.coatings or key + ".ZEC" in cat.coatings:
            try:
                cat.compile(key)
                return cat, key
            except ValueError as exc:
                notes.append(
                    f"{where}: coating {name} in {file} cannot be evaluated ({exc}); the surface is counted as uncoated."
                )
                return None
    searched = ", ".join(file for file, _ in catalogues) or "none"
    notes.append(
        f"{where}: coating {name} is not defined in the coating files available (searched: {searched}); the surface is counted as uncoated."
    )
    return None


def _tr_alpha(material, name, wavelength):
    """Absorption coefficient (1/mm) of a medium, or (None, reason)."""
    if isinstance(material, CatalogueGlass):
        rows = sorted(material.data.get("transmission") or [])
        if not rows:
            return None, f"{name}: the catalogue entry has no internal-transmittance data"
        if wavelength < rows[0][0] or wavelength > rows[-1][0]:
            return (
                None,
                f"{name}: {wavelength:g} um lies outside its internal-transmittance data ({rows[0][0]:g} to {rows[-1][0]:g} um)",
            )
        if any(t <= 0 or thickness <= 0 for _, t, thickness in rows):
            raise ValueError(
                f"{name}: zero internal transmittance or thickness in the catalogue cannot be interpolated."
            )
        alpha = [-math.log(t) / thickness for _, t, thickness in rows]
        return float(np.interp(wavelength, [r[0] for r in rows], alpha)), None
    k_waves = getattr(material, "_k_wavelength", None)
    k_values = getattr(material, "_k", None)
    if k_waves is not None and k_values is not None and len(k_waves):
        k_waves = np.asarray(k_waves, float)
        if wavelength < k_waves.min() or wavelength > k_waves.max():
            return None, f"{name}: {wavelength:g} um lies outside its extinction data"
        k = float(np.interp(wavelength, k_waves, np.asarray(k_values, float)))
        return 4000 * math.pi * k / wavelength, None
    return None, f"{name}: no internal-transmittance or extinction data"


def _tr_field(lens, d, field_index, sampling, catalogues, notes):
    hx, hy = field_coords(d, field_index)
    surfaces = lens.surface_group.surfaces
    count = len(surfaces)
    # Design surface index of each engine surface (coordinate breaks have none).
    design_index = [i for i, s in enumerate(d["surfaces"]) if not i or s["type"] != "COORDBRK"]
    names = []
    current = "AIR"
    for j, i in enumerate(design_index):
        m = str(d["surfaces"][i]["material"] or "AIR").upper()
        if j == count - 1 or m == "MIRROR":
            m = current
        names.append(m)
        current = m
    finite_object = d["surfaces"][0]["thickness"] != "Infinity"
    default = CoatingCatalog("", primary_um=d["wavelengths"][d.get("primary", 0)]["value"])
    resolved = {}
    for j in range(1, count - 1):
        s = d["surfaces"][design_index[j]]
        name = s.get("coating")
        if name and str(name).upper() not in ("NONE", "_NONE_"):
            where = f"Surface {design_index[j]} ({s['id']})"
            resolved[j] = (_tr_resolve_coating(str(name), catalogues, where, notes), str(name))
    rows = []
    for w in [w for w in d["wavelengths"] if w["weight"] > 0]:
        wl = w["value"]
        if sampling["method"] == "gaussian":
            r = lens.trace_generic(hx, hy, sampling["px"], sampling["py"], wl)
            q = sampling["q"]
        else:
            r = lens.trace(hx, hy, wl, sampling["rings"], "hexapolar")
            q = np.full(len(np.atleast_1d(r.x)), 1.0)
        if lens.owb_unaimed:
            warnings.warn(aiming_warning(field_index, wl, lens.owb_unaimed, len(q)))
        mask = valid_rays(r)
        q = q / np.sum(q)
        qa = q[mask]
        geometric = float(np.sum(qa))
        n_arriving = int(np.sum(mask))
        pts = [
            np.stack([np.asarray(s.x), np.asarray(s.y), np.asarray(s.z)], -1)[mask]
            for s in surfaces
        ]
        dirs = [
            _tr_unit(np.stack([np.asarray(s.L), np.asarray(s.M), np.asarray(s.N)], -1)[mask])
            for s in surfaces
        ]
        index = [scalar(s.material_post.n(wl)) for s in surfaces]
        ledger = []
        bulk = np.ones(n_arriving)
        power = np.full(n_arriving, 2.0)
        if n_arriving:
            k0 = dirs[0]
            e1 = _tr_perpendicular(k0)
            e2 = np.cross(k0, e1)
            fields = np.stack([e1, e2]).astype(complex)  # (2, rays, 3)
        mean = lambda v: float(np.sum(qa * v) / geometric) if n_arriving else None
        for j in range(count - 1):
            if j:
                s = d["surfaces"][design_index[j]]
                mirror = str(s["material"]).upper() == "MIRROR"
                n1, n2 = index[j - 1], (index[j - 1] if mirror else index[j])
                coat = resolved.get(j)
                if s["type"] == "PARAXIAL":
                    # 0.17.0: an ideal lens has no Fresnel, coating or absorption loss.
                    # The polarization is carried over unchanged in amplitude: the
                    # field turns with the ray about k_in x k_out.
                    entry = {
                        "type": "surface",
                        "surface": design_index[j],
                        "id": s["id"],
                        "kind": "ideal lens",
                        "coating": None,
                        "coatingApplied": False,
                    }
                    if coat:
                        notes.append(
                            f"Surface {s['id']} is an ideal lens (PARAXIAL): its coating {coat[1]} is not applied."
                        )
                    if n_arriving:
                        k1, k2 = dirs[j - 1], dirs[j]
                        sv = np.cross(k1, k2)
                        length = np.linalg.norm(sv, axis=1)
                        sv = np.where(
                            (length > 1e-12)[:, None],
                            sv / np.maximum(length, 1e-300)[:, None],
                            _tr_perpendicular(k1),
                        )
                        p1, p2 = np.cross(k1, sv), np.cross(k2, sv)
                        es = np.sum(fields * sv, axis=-1)
                        ep = np.sum(fields * p1, axis=-1)
                        fields = es[..., None] * sv + ep[..., None] * p2
                        entry.update({"transmittance": 1.0, "s": 1.0, "p": 1.0})
                    ledger.append(entry)
                elif mirror or n1 != n2 or coat:
                    entry = {
                        "type": "surface",
                        "surface": design_index[j],
                        "id": s["id"],
                        "kind": "mirror" if mirror else "refraction",
                        "coating": coat[1] if coat else None,
                        "coatingApplied": bool(coat and coat[0]),
                    }
                    if n_arriving:
                        k1, k2 = dirs[j - 1], dirs[j]
                        normal = _tr_normals(surfaces[j], pts[j], wl)
                        cos_i = np.clip(np.abs(np.sum(k1 * normal, axis=1)), 1e-15, 1.0)
                        sv = np.cross(k1, normal)
                        length = np.linalg.norm(sv, axis=1)
                        sv = np.where(
                            (length > 1e-12)[:, None],
                            sv / np.maximum(length, 1e-300)[:, None],
                            _tr_perpendicular(k1),
                        )
                        p1, p2 = np.cross(k1, sv), np.cross(k2, sv)
                        if coat and coat[0]:
                            catalogue, coating = coat[0]
                            reverse = (names[j] in ("AIR", "")) and names[j - 1] not in ("AIR", "")
                        else:
                            catalogue, coating, reverse = default, "", False
                        amps = catalogue.amplitudes(
                            coating,
                            np.full(n_arriving, wl),
                            cos_i,
                            np.full(n_arriving, n1),
                            np.full(n_arriving, n2),
                            reflective=mirror,
                            reverse=reverse,
                        )
                        a_s, a_p = (amps["rs"], amps["rp"]) if mirror else (amps["ts"], amps["tp"])
                        es = np.sum(fields * sv, axis=-1)
                        ep = np.sum(fields * p1, axis=-1)
                        fields = (a_s * es)[..., None] * sv + (a_p * ep)[..., None] * p2
                        after = np.sum(np.abs(fields) ** 2, axis=(0, 2))
                        ratio = np.where(power > 0, after / np.where(power > 0, power, 1), 0.0)
                        power = after
                        key = "reflectance" if mirror else "transmittance"
                        entry.update(
                            {
                                key: mean(ratio),
                                "s": mean(np.abs(a_s) ** 2),
                                "p": mean(np.abs(a_p) ** 2),
                            }
                        )
                    ledger.append(entry)
            medium = names[j]
            if medium in ("AIR", "") or (j == 0 and not finite_object):
                continue
            alpha, reason = _tr_alpha(surfaces[j].material_post, medium, wl)
            if reason:
                notes.append(f"{reason}: its internal transmittance is counted as 1.")
            entry = {
                "type": "bulk",
                "after": design_index[j],
                "id": d["surfaces"][design_index[j]]["id"],
                "material": medium,
                "dataAvailable": reason is None,
            }
            if n_arriving:
                path = np.linalg.norm(pts[j + 1] - pts[j], axis=1)
                tau = np.exp(-(alpha or 0.0) * path)
                bulk = bulk * tau
                entry.update({"internalTransmittance": mean(tau), "meanPathMm": mean(path)})
            ledger.append(entry)
        surf = power / 2 if n_arriving else np.zeros(0)
        full = surf * bulk
        total = float(np.sum(qa * full))
        rows.append(
            {
                "wavelength": wl,
                "weight": w["weight"],
                "launched": int(len(q)),
                "lost": int(len(q) - n_arriving),
                "geometric": geometric,
                "surfaces": mean(surf),
                "bulk": mean(bulk),
                "arriving": mean(full),
                "total": total,
                "ledger": ledger,
            }
        )
    weight = sum(x["weight"] for x in rows)
    summary = {}
    for key in ("geometric", "surfaces", "bulk", "total"):
        values = [(x["weight"], x[key]) for x in rows if x[key] is not None]
        summary[key] = sum(a * b for a, b in values) / sum(a for a, _ in values) if values else None
    return rows, summary, weight


def seq_transmission(payload):
    """Transmission per field and wavelength: geometric, surfaces, bulk, total and a ledger."""
    start = time.perf_counter()
    d = payload["design"]
    o = payload.get("options", {})
    fields = o.get("fields") or list(range(len(d["fields"])))
    method = o.get("pupilSampling", "gaussian")
    rings = int(o.get("rings", 8))
    arms = int(o.get("arms", 12))
    if method not in ("hexapolar", "gaussian"):
        raise ValueError("pupilSampling must be hexapolar or gaussian.")
    if not 2 <= rings <= 100 or not 4 <= arms <= 64:
        raise ValueError("rings must be 2-100 and arms 4-64.")
    sampling = {"method": method, "rings": rings}
    if method == "gaussian":
        px, py, q = _seq_gauss_pupil(rings, arms)
        sampling.update({"px": px, "py": py, "q": q})
    notes = []
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        catalogues = _tr_catalogues(d, payload, notes)
        lens, mapping, frames = build_design(d)
        out = []
        for position, field_index in enumerate(fields):
            if position and d["aiming"] != "paraxial":
                lens, mapping, frames = build_design(d)
            rows, summary, _ = _tr_field(lens, d, field_index, sampling, catalogues, notes)
            f = d["fields"][field_index]
            out.append(
                {
                    "field": field_index,
                    "x": f["x"],
                    "y": f["y"],
                    "summary": summary,
                    "wavelengths": rows,
                }
            )
    return safe(
        {
            "fields": out,
            "warnings": list(dict.fromkeys(_seq_warnings(caught) + notes)),
            "note": _TR_NOTE,
            "definitions": {
                "geometric": "share of the launched pupil (quadrature weight) that reaches the image",
                "surfaces": "mean transmittance through all surface interactions, over the rays that arrive",
                "bulk": "mean internal transmittance of the glass paths, over the rays that arrive",
                "arriving": "mean of each arriving ray's full transmission (surfaces x bulk)",
                "total": "mean over launched rays of each ray's full transmission; a lost ray counts 0 (= geometric x arriving)",
                "ledger": "in sequence: surfaces (share of the light reaching the surface that passes it, or is reflected by a mirror, for the polarization state that arrives; s and p: the surface's own s and p power coefficients) and glass spaces (internal transmittance and mean path). Per ray the entries multiply to its full transmission; the means multiply exactly only when all rays are alike.",
                "summary": "wavelength-weighted means of the per-wavelength values",
            },
            "sampling": {
                "method": "Gaussian pupil quadrature" if method == "gaussian" else "hexapolar",
                "rings": rings,
                **({"arms": arms} if method == "gaussian" else {}),
            },
            "method": "Polarization ray trace along the geometric rays: 3x3 PRT matrices (s = k x normal) with power-normalised Fresnel or coating amplitude coefficients from the NSC coating code; bare mirrors as aluminium n = 0.7 + 7i; Beer-Lambert bulk absorption from AGF internal-transmittance rows (or a built-in glass's extinction data) over each ray's path. Coating layers face the air side of a surface (for a cemented surface, the incoming side).",
            "elapsedMs": (time.perf_counter() - start) * 1000,
        }
    )
