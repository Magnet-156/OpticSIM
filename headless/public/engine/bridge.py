"""Explicit, source-audited adapter to Optiland 0.6.2. Lengths inside the engine are mm."""

import json, math, time, warnings, re
import numpy as np
from scipy.spatial.transform import Rotation
from optiland.optic import Optic
from optiland.materials import Material, IdealMaterial
from optiland.materials.base import BaseMaterial
from optiland.materials.material_spec import MatchPolicy
from optiland.materials.catalog import MaterialCatalog
from optiland.physical_apertures import RadialAperture, RectangularAperture, EllipticalAperture
from dataclasses import dataclass
from typing import ClassVar
from optiland.geometries.newton_raphson import NewtonRaphsonGeometry
from optiland.surfaces.factories.geometry_configs import GeometryConfig
from optiland.surfaces.factories.geometry_factory import GeometryFactory

SCALE = {"MM": 1.0, "CM": 10.0, "M": 1000.0, "IN": 25.4, "INCH": 25.4}


def scalar(x):
    return float(np.asarray(x).reshape(-1)[0])


def safe(x):
    if isinstance(x, np.ndarray):
        # Finite numeric arrays already convert to JSON-native scalars. Avoid
        # revisiting every detector pixel in Python; keep nonfinite handling.
        if (
            x.dtype.kind in "biu"
            or x.dtype.kind == "f"
            and x.dtype.itemsize <= 8
            and np.isfinite(x).all()
        ):
            return x.tolist()
        return safe(x.tolist())
    if isinstance(x, (np.floating, float)):
        return float(x) if np.isfinite(x) else None
    if isinstance(x, np.integer):
        return int(x)
    if isinstance(x, dict):
        return {str(k): safe(v) for k, v in x.items()}
    if isinstance(x, (list, tuple)):
        return [safe(v) for v in x]
    return x


class CatalogueGlass(BaseMaterial):
    def __init__(self, data):
        super().__init__()
        self.data = data
        if data["formula"] not in range(1, 14):
            raise ValueError(
                f"Unsupported dispersion formula for {data['name']}: {data['formula']}"
            )
        if (
            data.get("thermal")
            and len(data["thermal"]) >= 7
            and abs(data["thermal"][6] - 20) > 1e-9
        ):
            raise ValueError(
                f"{data['name']}: catalogue reference temperature is not 20°C; thermal normalization is required."
            )

    def _calculate_n(self, wavelength, **kwargs):
        w = np.asarray(wavelength, dtype=float)
        if np.any(w < self.data["min"]) or np.any(w > self.data["max"]):
            raise ValueError(
                f"{self.data['name']}: wavelength lies outside the catalogue dispersion range."
            )
        c = self.data["coefficients"]
        q = w * w
        code = self.data["formula"]
        need = {1: 6, 2: 6, 3: 6, 4: 5, 5: 3, 6: 8, 7: 4, 8: 4, 9: 5, 10: 8, 11: 10, 12: 8, 13: 9}[
            code
        ]
        if len(c) < need:
            raise ValueError(f"{self.data['name']}: incomplete dispersion coefficients.")
        if code == 1:
            n2 = c[0] + c[1] * q + c[2] / q + c[3] / q**2 + c[4] / q**3 + c[5] / q**4
        elif code == 2:
            n2 = 1 + sum(c[j] * q / (q - c[j + 1]) for j in (0, 2, 4))
        elif code == 3:
            L = 1 / (q - 0.028)
            return c[0] + c[1] * L + c[2] * L**2 + c[3] * q + c[4] * q**2 + c[5] * q**3
        elif code == 4:
            n2 = 1 + c[0] + c[1] * q / (q - c[2] ** 2) + c[3] / (q - c[4] ** 2)
        elif code == 5:
            return c[0] + c[1] / w + c[2] / w**3.5
        elif code == 6:
            n2 = 1 + sum(c[j] * q / (q - c[j + 1]) for j in (0, 2, 4, 6))
        elif code == 7:
            n2 = c[0] + c[1] / (q - c[2]) - c[3] * q
        elif code == 8:
            n2 = c[0] + c[1] * q / (q - c[2]) - c[3] * q
        elif code == 9:
            n2 = c[0] + c[1] * q / (q - c[2]) + c[3] * q / (q - c[4])
        elif code == 10:
            n2 = c[0] + c[1] * q + sum(c[j] / q ** (j - 1) for j in range(2, 8))
        elif code == 11:
            n2 = 1 + sum(c[j] * q / (q - c[j + 1]) for j in (0, 2, 4, 6, 8))
        elif code == 12:
            n2 = (
                c[0]
                + c[1] * q
                + sum(c[j] / q ** (j - 1) for j in range(2, 6))
                + c[6] * q**2
                + c[7] * q**3
            )
        elif code == 13:
            n2 = c[0] + c[1] * q + c[2] * q**2 + sum(c[j] / q ** (j - 2) for j in range(3, 9))
        if np.any(n2 <= 0) or not np.all(np.isfinite(n2)):
            raise ValueError(f"Invalid refractive index for {self.data['name']}")
        return np.sqrt(n2)

    def _calculate_k(self, wavelength, **kwargs):
        w = np.asarray(wavelength, dtype=float)
        # Geometric tracing does not claim radiometric throughput. Absorption remains in the project.
        return np.zeros_like(w)

    def to_dict(self):
        return {"type": "CatalogueGlass", "data": self.data}

    @classmethod
    def from_dict(cls, data):
        return cls(data["data"])


_material_cache = {}


def used_wavelengths(d):
    """Wavelengths the trace evaluates: those with weight, and the primary (paraxial data)."""
    rows = d["wavelengths"]
    values = [w["value"] for w in rows if w.get("weight", 1) > 0]
    primary = d.get("primary")
    if type(primary) is int and 0 <= primary < len(rows):
        values.append(rows[primary]["value"])
    return values or [w["value"] for w in rows]


def alias_warning(name, resolved):
    return f"{name} resolved to the catalogue data of {resolved}: BK7 is accepted as a name for SCHOTT N-BK7, the only alias. Name the glass N-BK7, or import the AGF data of the glass that is meant."


def catalogue_glass(name, catalog, bounds=None):
    """The catalogue glass with exactly this name, or ValueError.

    Optiland's strict match also accepts another glass whose equivalence class
    carries the name (BK7 finds S-BSL7 in the Ohara catalogue, SF11 finds ZF13
    in CDGM's). Such a hit is not the glass named and is refused; the one
    documented alias, BK7 for SCHOTT N-BK7, is returned with a warning text.
    """
    limits = {"min_wavelength": bounds[0], "max_wavelength": bounds[1]} if bounds else {}
    material = Material(
        name,
        catalog=catalog.lower() if catalog else None,
        match_policy=MatchPolicy.STRICT,
        **limits,
    )
    resolved = str(material.material_data.get("filename_no_ext", "")).upper()
    if resolved == name:
        return material, None
    if name == "BK7" and resolved == "N-BK7":
        return material, alias_warning(name, resolved)
    raise ValueError(f"{name} matched the catalogue data of {resolved}, which is another glass.")


def resolve_material(name, d):
    name = name.upper()
    if name in ("AIR", ""):
        return "air"
    if name == "MIRROR":
        return "mirror"
    custom = [g for g in d["glasses"] if g["name"].upper() == name]
    if len(custom) > 1:
        raise ValueError(f"Ambiguous imported material {name}; multiple catalogues define it.")
    if custom:
        return CatalogueGlass(custom[0])
    # Zero-weight wavelengths are not traced and do not restrict the glass.
    used = used_wavelengths(d)
    bounds = (min(used), max(used))
    key = (name, tuple(d.get("catalogs", [])), bounds)
    if key not in _material_cache:
        catalogs = d.get("catalogs", []) or [None]
        found = None
        for catalog in catalogs:
            try:
                found = catalogue_glass(name, catalog, bounds)
                break
            except (ValueError, KeyError):
                pass
        if found is None:
            for catalog in catalogs:
                try:
                    material, _ = catalogue_glass(name, catalog)
                except (ValueError, KeyError):
                    continue
                data = material.material_data
                raise ValueError(
                    f"Material {name}: the catalogue dispersion data covers {data['min_wavelength']:g} to {data['max_wavelength']:g} µm, but the design uses {bounds[0]:g} to {bounds[1]:g} µm (the wavelengths with weight and the primary). No index has been extrapolated or substituted; change the wavelengths or import AGF data that covers them."
                )
            raise ValueError(
                f"Material {name} could not be resolved exactly. Import its AGF catalogue; no substitute index has been used."
            )
        _material_cache[key] = found
    material, warning = _material_cache[key]
    if warning:
        warnings.warn(warning, UserWarning, stacklevel=2)
    return material


class BiconicGeometry(NewtonRaphsonGeometry):
    """Standard BICONICX sag (headless 0.17.0).

    z = (cx x^2 + cy y^2) / (1 + sqrt(1 - (1+kx) cx^2 x^2 - (1+ky) cy^2 y^2)).
    Optiland's own BiconicGeometry adds two separate conic sags (zx + zy), a
    different surface: with Rx = Ry it is not a sphere. The base radius (used by
    the paraxial trace and the starting guess) is the y radius.
    """

    def __init__(
        self,
        coordinate_system,
        radius_x,
        radius_y,
        conic_x=0.0,
        conic_y=0.0,
        tol=1e-12,
        max_iter=100,
    ):
        super().__init__(coordinate_system, radius_y, conic_y, tol, max_iter)
        self.Rx, self.Ry, self.kx, self.ky = (
            float(radius_x),
            float(radius_y),
            float(conic_x),
            float(conic_y),
        )
        self.is_symmetric = False

    def _c(self):
        cx = 0.0 if not np.isfinite(self.Rx) or self.Rx == 0 else 1.0 / self.Rx
        cy = 0.0 if not np.isfinite(self.Ry) or self.Ry == 0 else 1.0 / self.Ry
        return cx, cy

    def sag(self, x=0, y=0):
        cx, cy = self._c()
        x, y = np.asarray(x, dtype=float), np.asarray(y, dtype=float)
        with np.errstate(invalid="ignore"):
            q = np.sqrt(1 - (1 + self.kx) * cx * cx * x * x - (1 + self.ky) * cy * cy * y * y)
        return (cx * x * x + cy * y * y) / (1 + q)

    def _surface_normal(self, x, y):
        cx, cy = self._c()
        x, y = np.asarray(x, dtype=float), np.asarray(y, dtype=float)
        a, b = (1 + self.kx) * cx * cx, (1 + self.ky) * cy * cy
        with np.errstate(invalid="ignore", divide="ignore"):
            q = np.sqrt(np.maximum(1 - a * x * x - b * y * y, 1e-14))
            n = cx * x * x + cy * y * y
            fx = (2 * cx * x * (1 + q) + n * a * x / q) / (1 + q) ** 2
            fy = (2 * cy * y * (1 + q) + n * b * y / q) / (1 + q) ** 2
        mag = np.sqrt(fx * fx + fy * fy + 1.0)
        return fx / mag, fy / mag, -1.0 / mag

    def flip(self):
        self.Rx, self.Ry, self.radius = -self.Rx, -self.Ry, -self.radius

    def scale(self, scale_factor):
        super().scale(scale_factor)
        self.Rx, self.Ry = self.Rx * scale_factor, self.Ry * scale_factor

    def __str__(self):
        return "biconic"


@dataclass
class _BiconicConfig(GeometryConfig):
    surface_type: ClassVar[str] = "biconic"
    radius_x: float = np.inf
    radius_y: float = np.inf
    conic_x: float = 0.0
    conic_y: float = 0.0
    tol: float = 1e-12
    max_iter: int = 100


GeometryFactory.register(
    "biconic",
    lambda cs, c: BiconicGeometry(
        cs, c.radius_x, c.radius_y, c.conic_x, c.conic_y, c.tol, c.max_iter
    ),
    _BiconicConfig,
    overwrite=True,
)


class IrregularGeometry(NewtonRaphsonGeometry):
    """Standard IRREGULA sag terms (headless 0.18.0), in the surface's own frame.

    z = standard sag + Zs rho^4 + Za rho'y^2 + Zc rho^2 rho'y, with
    rho = (x, y) / rmax (rmax = the semi-diameter), rho'y = rho_y cos(theta) -
    rho_x sin(theta). The decentre and tilts (PARM 1-4) are applied to the
    surface frame in build_design, not here.
    """

    def __init__(
        self, coordinate_system, radius, conic, rmax, zs, za, zc, theta, tol=1e-12, max_iter=100
    ):
        super().__init__(coordinate_system, radius, conic, tol, max_iter)
        self.rmax, self.zs, self.za, self.zc = float(rmax), float(zs), float(za), float(zc)
        self.theta = float(theta)
        self.is_symmetric = False

    def _terms(self, x, y):
        x, y = np.asarray(x, dtype=float), np.asarray(y, dtype=float)
        s, c = math.sin(math.radians(self.theta)), math.cos(math.radians(self.theta))
        px, py = x / self.rmax, y / self.rmax
        return px, py, px * px + py * py, py * c - px * s, s, c

    def sag(self, x=0, y=0):
        x, y = np.asarray(x, dtype=float), np.asarray(y, dtype=float)
        r2 = x * x + y * y
        k = self.k
        cv = 0.0 if not np.isfinite(self.radius) or self.radius == 0 else 1.0 / self.radius
        with np.errstate(invalid="ignore"):
            z = cv * r2 / (1 + np.sqrt(1 - (1 + k) * cv * cv * r2))
        _, _, rho2, u, _, _ = self._terms(x, y)
        return z + self.zs * rho2 * rho2 + self.za * u * u + self.zc * rho2 * u

    def _surface_normal(self, x, y):
        x, y = np.asarray(x, dtype=float), np.asarray(y, dtype=float)
        k = self.k
        cv = 0.0 if not np.isfinite(self.radius) or self.radius == 0 else 1.0 / self.radius
        with np.errstate(invalid="ignore", divide="ignore"):
            q = np.sqrt(np.maximum(1 - (1 + k) * cv * cv * (x * x + y * y), 1e-14))
        px, py, rho2, u, s, c = self._terms(x, y)
        fx = (
            cv * x / q
            + (4 * self.zs * rho2 * px - 2 * self.za * u * s + self.zc * (2 * px * u - rho2 * s))
            / self.rmax
        )
        fy = (
            cv * y / q
            + (4 * self.zs * rho2 * py + 2 * self.za * u * c + self.zc * (2 * py * u + rho2 * c))
            / self.rmax
        )
        mag = np.sqrt(fx * fx + fy * fy + 1.0)
        return fx / mag, fy / mag, -1.0 / mag

    def flip(self):
        self.radius = -self.radius
        self.zs, self.za, self.zc = -self.zs, -self.za, -self.zc

    def scale(self, scale_factor):
        super().scale(scale_factor)
        self.rmax *= scale_factor
        self.zs, self.za, self.zc = (v * scale_factor for v in (self.zs, self.za, self.zc))

    def __str__(self):
        return "irregular"


@dataclass
class _IrregularConfig(GeometryConfig):
    surface_type: ClassVar[str] = "irregular"
    radius: float = np.inf
    conic: float = 0.0
    rmax: float = 1.0
    zs: float = 0.0
    za: float = 0.0
    zc: float = 0.0
    theta: float = 0.0
    tol: float = 1e-12
    max_iter: int = 100


GeometryFactory.register(
    "irregular",
    lambda cs, c: IrregularGeometry(
        cs, c.radius, c.conic, c.rmax, c.zs, c.za, c.zc, c.theta, c.tol, c.max_iter
    ),
    _IrregularConfig,
    overwrite=True,
)

XY_TYPES = ("TOROIDAL", "BICONICX")


def anamorphic_surfaces(d):
    """IDs of toroidal and biconic surfaces whose x and y vertex curvatures differ."""
    out = []
    for s in d["surfaces"]:
        if s["type"] in XY_TYPES:
            rx = s["params"][0] if s["params"] else 0
            if (1 / rx if rx else 0.0) != (1 / s["radius"] if s["radius"] else 0.0):
                out.append(s["id"])
    return out


def first_order_note(d):
    ids = anamorphic_surfaces(d)
    if ids:
        return (
            "First-order values (EFL, BFL, f-number) are for the y section: surface(s) "
            + ", ".join(ids)
            + " have a different curvature in x."
        )
    return None


def refuse_ideal_lens(d, analysis):
    """Wavefront-based analyses are not returned through a PARAXIAL surface."""
    for s in d["surfaces"]:
        if s["type"] == "PARAXIAL":
            raise ValueError(
                f"{analysis} is not available for a design with an ideal lens (PARAXIAL surface {s['id']}): Optiland adds the optical path f - sqrt(h^2 + f^2) at the lens, the ideal-lens path for a collimated beam on the axis only; for other beams the wavefront through it has not been verified, so none is returned. Spot, first-order and transmission results are exact."
            )


def rotation_break(params):
    p = list(params) + [0] * 6
    rx = Rotation.from_rotvec([math.radians(p[2]), 0, 0]).as_matrix()
    ry = Rotation.from_rotvec([0, math.radians(p[3]), 0]).as_matrix()
    rz = Rotation.from_rotvec([0, 0, math.radians(p[4])]).as_matrix()
    R = rx @ ry @ rz if p[5] == 0 else rz @ ry @ rx
    return R


def build_design(d):
    retained = d.get("source", {}).get("text", "") + "\n" + "\n".join(d.get("header", []))
    if (
        d.get("mode", "SEQ") != "SEQ"
        or d.get("objects")
        or any(s.get("type", "").upper() == "NONSEQCO" for s in d.get("surfaces", []))
        or re.search(r"^\s*(?:MODE\s+NSC\b|TYPE\s+NONSEQCO\b|NSOH\s+)", retained, re.I | re.M)
    ):
        raise ValueError(
            "Non-sequential and mixed-mode ray tracing are not implemented. This design is for inspection only."
        )
    scale = SCALE[d["units"]]
    lens = Optic(name=d["name"])
    lens.polarization = "ignore"
    R = np.eye(3)
    pos = np.zeros(3)
    mapping = []
    frames = []
    current = "air"
    wavelengths = [w["value"] for w in d["wavelengths"]]
    traced = used_wavelengths(d)
    for original, s in enumerate(d["surfaces"]):
        thick = np.inf if s["thickness"] == "Infinity" else s["thickness"] * scale
        if original == 0:
            current = resolve_material(s["material"], d)
            if current == "mirror":
                raise ValueError("Object space cannot be a mirror.")
            lens.surfaces.add(index=0, radius=np.inf, thickness=thick, material=current)
            mapping.append(original)
            frames.append((np.eye(3), np.array([0, 0, -thick])))
            continue
        if s["type"] == "COORDBRK":
            rb = rotation_break(s["params"])
            p = s["params"]
            v = np.array([p[0] * scale, p[1] * scale, 0.0])
            pos = pos + R @ (v if p[5] == 0 else rb @ v)
            R = R @ rb
            pos = pos + R @ np.array([0, 0, thick])
            continue
        material = resolve_material(s["material"], d)
        if original == len(d["surfaces"]) - 1:
            material = current
        if not isinstance(material, str):
            for w in traced:
                n = scalar(material.n(w))
                if not np.isfinite(n) or n <= 0:
                    raise ValueError(f"Invalid material index at {w} µm.")
        a = s["aperture"]
        aperture = None
        if a["type"] == "circular":
            aperture = RadialAperture(r_max=a["max"] * scale, r_min=a["min"] * scale)
        elif a["type"] == "rectangular":
            aperture = RectangularAperture(
                -a["x"] * scale, a["x"] * scale, -a["y"] * scale, a["y"] * scale
            )
        elif a["type"] == "elliptical":
            aperture = EllipticalAperture(a["x"] * scale, a["y"] * scale)
        st = {
            "STANDARD": "standard",
            "EVENASPH": "even_asphere",
            "ODDASPHE": "odd_asphere",
            "TOROIDAL": "toroidal",
            "BICONICX": "biconic",
            "PARAXIAL": "paraxial",
            "IRREGULA": "irregular" if any(s["params"][4:7]) else "standard",
        }.get(s["type"])
        if not st:
            raise ValueError(f"Unsupported surface type {s['type']}")
        kw = {
            "index": len(mapping),
            "surface_type": st,
            "radius": s["radius"] * scale if s["radius"] else np.inf,
            "conic": s["conic"],
            "material": material,
            "is_stop": s["stop"],
            "comment": s["comment"],
            "x": float(pos[0]),
            "y": float(pos[1]),
            "z": float(pos[2]),
            "aperture": aperture,
        }
        # 0.18.0: an irregular surface is decentred, then tilted about x, then
        # about y, around its own vertex (a coordinate break of order 0); rays
        # return to the nominal frame afterwards, so later surfaces stay put.
        Rs, ps = R, pos
        if s["type"] == "IRREGULA":
            p = list(s["params"]) + [0] * 8
            if not s["semiDiameter"] > 0:
                raise ValueError(
                    f"Surface {s['id']}: an irregular surface needs a fixed positive semi-diameter, to which its terms are normalised."
                )
            if any(p[:4]):
                ps = pos + R @ np.array([p[0] * scale, p[1] * scale, 0.0])
                Rs = R @ rotation_break([0, 0, p[2], p[3], 0, 0])
                kw.update(x=float(ps[0]), y=float(ps[1]), z=float(ps[2]))
            if st == "irregular":
                kw.update(
                    rmax=s["semiDiameter"] * scale,
                    zs=p[4] * scale,
                    za=p[5] * scale,
                    zc=p[6] * scale,
                    theta=p[7],
                )
        angles = Rotation.from_matrix(Rs).as_euler("xyz")
        kw.update(rx=float(angles[0]), ry=float(angles[1]), rz=float(angles[2]))
        if st in ("even_asphere", "odd_asphere"):
            powers = [
                2 * (j + 1) if st == "even_asphere" else j + 1 for j in range(len(s["params"]))
            ]
            kw.update(
                coefficients=[c * scale ** (1 - p) for c, p in zip(s["params"], powers)],
                tol=1e-10,
                max_iter=100,
            )
        # 0.17.0: toroidal (standard ZMX definition, Optiland's ToroidalGeometry), biconic
        # (BiconicGeometry above) and the ideal lens. A zero x radius or
        # radius of rotation is infinite.
        rx = s["params"][0] * scale if s["params"] and s["params"][0] else np.inf
        if st == "toroidal":
            kw.update(
                radius_x=rx,
                radius_y=kw["radius"],
                toroidal_coeffs_poly_y=[
                    c * scale ** (1 - 2 * j) for j, c in enumerate(s["params"][1:], start=1)
                ],
                tol=1e-12,
                max_iter=100,
            )
        elif st == "biconic":
            kw.update(
                radius_x=rx, radius_y=kw["radius"], conic_x=s["params"][1], conic_y=s["conic"]
            )
        elif st == "paraxial":
            kw.update(f=s["params"][0] * scale)
        lens.surfaces.add(**kw)
        lens.surfaces.surfaces[-1].thickness = thick
        mapping.append(original)
        frames.append((Rs.copy(), ps.copy()))
        if material != "mirror":
            current = material
        pos = pos + R @ np.array([0, 0, thick])
    ap = d["aperture"]
    lens.set_aperture(ap["type"], ap["value"] * scale if ap["type"] == "EPD" else ap["value"])
    if ap["type"] == "imageFNO":
        # Each reflection reverses the sign of the engine's focal length, so
        # Optiland's EPD = f2 / N is negative for a focusing system with an odd
        # number of mirrors. The sign is restored here; a diverging system
        # still gives a negative pupil and is refused below.
        mirrors = sum(
            1
            for s in d["surfaces"][1:-1]
            if s["type"] != "COORDBRK" and s["material"].upper() == "MIRROR"
        )
        if mirrors % 2:
            aperture = lens.aperture
            aperture.compute_epd = lambda paraxial, wavelength=None: -paraxial.f2() / aperture.value
    if ap["type"] == "objectNA":
        obj = lens.surfaces.surfaces[0].material_post
        if not 0 < ap["value"] < scalar(obj.n(wavelengths[d["primary"]])):
            raise ValueError(
                "Object numerical aperture must be smaller than the object-space refractive index."
            )
    lens.fields.set_type("angle" if d["fieldType"] == 0 else "object_height")
    for f in d["fields"]:
        lens.fields.add(
            x=f["x"] * (1 if d["fieldType"] == 0 else scale),
            y=f["y"] * (1 if d["fieldType"] == 0 else scale),
        )
    for i, w in enumerate(d["wavelengths"]):
        lens.wavelengths.add(value=w["value"], weight=w["weight"], is_primary=i == d["primary"])
    lens.ray_tracer.set_aiming(d["aiming"], max_iter=40, tol=1e-9)
    prepare_aimer(lens)
    epd = scalar(lens.paraxial.EPD())
    if not np.isfinite(epd) or epd <= 0:
        raise ValueError(
            "The specified aperture produces an invalid entrance pupil. Check the aperture and optical power."
        )
    original_trace = lens.trace
    original_generic = lens.trace_generic

    def checked_trace(*args, **kwargs):
        rays = original_trace(*args, **kwargs)
        check_intersections(lens, frames)
        return rays

    def checked_generic(*args, **kwargs):
        rays = original_generic(*args, **kwargs)
        check_intersections(lens, frames)
        return rays

    lens.trace = checked_trace
    lens.trace_generic = checked_generic
    return lens, mapping, frames


def prepare_aimer(lens):
    """Create the ray aimer now and correct it from the adapter.

    Optiland builds the aimer at the first trace; it is built here so that two
    things can be attached to this instance (the library itself is unchanged):

    * The iterative solver behind robust aiming starts from a paraxial slope
      "height at the stop per launch height". For an object at infinity
      Optiland 0.6.2 reads it one surface after the stop (its height array
      starts at surface 1 but is indexed with the stop index). With the image
      near focus behind the stop that height is about zero, the first Newton
      step diverges and nearly every ray is dropped. The slope is taken at the
      stop instead.
    * Every aiming call records its launch rays (lens.owb_launch, used for the
      exact launch-plane phase of the wavefront) and how many of them the aimer
      could not solve (lens.owb_unaimed), so that callers can report those
      rays instead of counting them as vignetted.
    """
    generator = lens.ray_tracer.ray_generator
    config = lens.ray_tracer.ray_aiming_config
    generator.set_ray_aiming(**config)
    generator._current_config = config.copy()
    aimer = generator.aimer
    solver = getattr(aimer, "_iterative", aimer)
    if hasattr(solver, "_get_paraxial_jacobian"):
        inherited = solver._get_paraxial_jacobian

        def jacobian(wavelength, stop_idx, is_inf):
            if not is_inf:
                return inherited(wavelength, stop_idx, is_inf)
            paraxial = lens.paraxial
            y, _ = paraxial.trace_generic(
                1.0, 0.0, paraxial.surfaces.positions[1], wavelength, skip=1
            )
            return scalar(y[stop_idx - 1])

        solver._get_paraxial_jacobian = jacobian
    aim = aimer.aim_rays

    def aim_rays(*args, **kwargs):
        launch = aim(*args, **kwargs)
        total = sum(np.asarray(v, dtype=float) for v in launch)
        lens.owb_launch = launch
        lens.owb_unaimed = int(np.sum(~np.isfinite(total)))
        return launch

    aimer.aim_rays = aim_rays
    lens.owb_launch = None
    lens.owb_unaimed = 0


def aiming_warning(field_index, wavelength, failed, launched):
    return f"Field {field_index}, {wavelength:g} um: ray aiming did not converge for {failed} of {launched} pupil rays. They are counted as lost, but this is the aiming solver failing or a stop point that no ray reaches, not aperture vignetting; the results of this field use the remaining rays only."


def check_intersections(lens, frames):
    """Reject finite but nonconverged asphere hits and unmodelled virtual paths.

    The checks run on public trace calls, including those made by wavefront/FFT
    analyses. Trial rays inside the aiming solver are checked once it returns.
    """
    xyz = np.stack((lens.surfaces.x, lens.surfaces.y, lens.surfaces.z), axis=2)
    directions = np.stack((lens.surfaces.L, lens.surfaces.M, lens.surfaces.N), axis=2)
    intensity = np.asarray(lens.surfaces.intensity)
    for i in range(1, len(frames)):
        active = (
            (intensity[i - 1] > 0)
            & np.all(np.isfinite(xyz[i]), axis=1)
            & np.all(np.isfinite(directions[i - 1]), axis=1)
        )
        if not np.any(active):
            continue
        t = np.sum((xyz[i] - xyz[i - 1]) * directions[i - 1], axis=1)
        if np.any(t[active] < -1e-8):
            raise ValueError(
                f"Surface {i}: backward/virtual propagation detected. Check overlapping geometry and signed distances."
            )
        R, origin = frames[i]
        local = R.T @ (xyz[i, active].T - origin[:, None])
        with np.errstate(all="ignore"):
            sag = lens.surfaces.surfaces[i].geometry.sag(local[0], local[1])
        residual = np.abs(local[2] - sag)
        tolerance = 1e-8 + 1e-11 * np.maximum(1, np.abs(local[2]))
        if np.any(~np.isfinite(residual)) or np.any(residual > tolerance):
            raise ValueError(
                f"Surface {i}: intersection did not satisfy the surface sag equation. No optical result was accepted."
            )


def valid_rays(r):
    return (
        np.isfinite(r.x)
        & np.isfinite(r.y)
        & np.isfinite(r.z)
        & np.isfinite(r.L)
        & np.isfinite(r.M)
        & np.isfinite(r.N)
        & (r.i > 0)
    )


def local_points(r, frame):
    R, t = frame
    return R.T @ (np.vstack((r.x, r.y, r.z)) - t[:, None])


def field_coords(d, index):
    f = d["fields"][index]
    maximum = max(math.hypot(f["x"], f["y"]) for f in d["fields"]) or 1
    return f["x"] / maximum, f["y"] / maximum


def trace_design(d, options):
    start = time.perf_counter()
    lens, mapping, frames = build_design(d)
    field_index = int(options.get("field", 0))
    hx, hy = field_coords(d, field_index)
    rings = int(options.get("rings", 8))
    if not 2 <= rings <= 100:
        raise ValueError("Ray sampling must be between 2 and 100 rings.")
    data = []
    paths = []
    lost = 0
    launched = 0
    for wi, w in enumerate(d["wavelengths"]):
        if w["weight"] <= 0:
            continue
        r = lens.trace(hx, hy, w["value"], rings, "hexapolar")
        mask = valid_rays(r)
        if lens.owb_unaimed:
            warnings.warn(aiming_warning(field_index, w["value"], lens.owb_unaimed, len(mask)))
        local = local_points(r, frames[-1])
        launched += len(mask)
        lost += int(np.sum(~mask))
        pts = np.stack([local[0, mask], local[1, mask]], axis=1)
        data.append(
            {
                "wavelength": w["value"],
                "weight": w["weight"],
                "points": pts,
                "lost": int(np.sum(~mask)),
                "launched": len(mask),
            }
        )
        # Copy display rays before subsequent tracing overwrites engine buffers.
        rlayout = lens.trace_generic(hx, hy, np.zeros(11), np.linspace(-1, 1, 11), w["value"])
        xyz = np.stack(
            [
                np.array(lens.surfaces.x, copy=True),
                np.array(lens.surfaces.y, copy=True),
                np.array(lens.surfaces.z, copy=True),
            ],
            axis=2,
        )
        alive = np.asarray(lens.surfaces.intensity) > 0
        for j in range(xyz.shape[1]):
            terminated = False
            for k in range(xyz.shape[0]):
                if terminated:
                    xyz[k, j, :] = np.nan
                if not alive[k, j] or not np.all(np.isfinite(xyz[k, j])):
                    terminated = True
        for j in range(xyz.shape[1]):
            paths.append({"wavelength": w["value"], "points": xyz[:, j, :]})
    if not data or sum(len(x["points"]) for x in data) == 0:
        raise ValueError(
            "No rays reached the image. Check geometry, stop, apertures, material and image position."
        )
    weights = np.concatenate([np.full(len(x["points"]), x["weight"] / x["launched"]) for x in data])
    points = np.concatenate([x["points"] for x in data])
    weights /= np.sum(weights)
    centroid = np.sum(points * weights[:, None], axis=0)
    rad = np.linalg.norm(points - centroid, axis=1)
    rms = float(np.sqrt(np.sum(weights * rad**2)))
    geo = float(np.max(rad))
    order = np.argsort(rad)
    cum = np.cumsum(weights[order])
    radii = rad[order]
    shape = []
    for engine_index, original in enumerate(mapping):
        if original == 0:
            continue
        s = d["surfaces"][original]
        semi = s["semiDiameter"] * SCALE[d["units"]]
        if semi <= 0:
            semi = max(d["aperture"]["value"] * SCALE[d["units"]] / 2, 1)
        y = np.linspace(-semi, semi, 100)
        x = np.zeros_like(y)
        g = lens.surfaces.surfaces[engine_index].geometry
        with np.errstate(all="ignore"):
            z = g.sag(x, y)
        R, t = frames[engine_index]
        pts = (R @ np.vstack([x, y, z]) + t[:, None]).T
        shape.append(
            {
                "surface": original,
                "material": s["material"],
                "stop": s["stop"],
                "points": pts,
                "vertex": t,
            }
        )
    metrics = {
        "rms": rms,
        "geometricRadius": geo,
        "centroid": centroid,
        "launched": launched,
        "lost": lost,
        "encircled80": float(radii[np.searchsorted(cum, 0.8)]),
        "efl": None,
        "bfl": None,
        "fno": None,
    }
    centered = not any(s["type"] == "COORDBRK" and any(s["params"][:5]) for s in d["surfaces"])
    if centered and first_order_note(d):
        warnings.warn(first_order_note(d))
    if centered:
        try:
            metrics["efl"] = scalar(lens.paraxial.f2())
            metrics["bfl"] = scalar(lens.paraxial.F2()) + frames[-1][1][2] - frames[-2][1][2]
            metrics["fno"] = (
                abs(metrics["efl"]) / (d["aperture"]["value"] * SCALE[d["units"]])
                if d["aperture"]["type"] == "EPD"
                else None
            )
        except (ValueError, ZeroDivisionError, FloatingPointError):
            pass
    fans = []
    for w in d["wavelengths"]:
        if w["weight"] <= 0:
            continue
        chief = lens.trace_generic(hx, hy, 0.0, 0.0, w["value"])
        ch = local_points(chief, frames[-1])[:, 0]
        for axis in ("x", "y"):
            p = np.linspace(-1, 1, 65)
            r = lens.trace_generic(
                hx,
                hy,
                p if axis == "x" else np.zeros_like(p),
                p if axis == "y" else np.zeros_like(p),
                w["value"],
            )
            loc = local_points(r, frames[-1])
            mask = valid_rays(r)
            val = loc[0 if axis == "x" else 1] - ch[0 if axis == "x" else 1]
            val[~mask] = np.nan
            fans.append({"wavelength": w["value"], "axis": axis, "pupil": p, "values": val})
    return {
        "spots": data,
        "paths": paths,
        "surfaces": shape,
        "metrics": metrics,
        "fans": fans,
        "encircled": {
            "radius": radii[:: max(1, len(radii) // 200)],
            "fraction": cum[:: max(1, len(radii) // 200)],
        },
        "elapsedMs": (time.perf_counter() - start) * 1000,
        "engine": "Optiland 0.6.2 · NumPy float64 · WebAssembly",
        "field": field_index,
        "rings": rings,
    }


def diffraction(d, options):
    start = time.perf_counter()
    refuse_ideal_lens(d, "The PSF")
    if anamorphic_surfaces(d):
        raise ValueError(
            "The PSF is not available when x and y differ (toroidal or biconic surfaces "
            + ", ".join(anamorphic_surfaces(d))
            + "): its image-plane grid uses one f-number for both axes. Use mtf, which scales each axis."
        )
    if any(s["type"] == "COORDBRK" and any(s["params"][:5]) for s in d["surfaces"]):
        raise ValueError(
            "Diffraction is currently restricted to centered systems; tilted/decentered reference-pupil mapping needs validation."
        )
    if d["aiming"] != "paraxial":
        raise ValueError(
            "Scalar diffraction with real ray aiming is not yet validated. Keep real aiming for geometry; do not switch it merely to obtain a diffraction result."
        )
    if any(
        f["x"] != 0 or f["y"] != 0
        for i, f in enumerate(d["fields"])
        if i == int(options.get("field", 0))
    ):
        raise ValueError(
            "This validated scalar diffraction path currently requires an on-axis field."
        )
    lens, mapping, frames = build_design(d)
    if not np.isclose(
        scalar(lens.surfaces.surfaces[-1].material_pre.n(d["wavelengths"][d["primary"]]["value"])),
        1,
    ):
        raise ValueError("Immersion-image diffraction is not yet validated.")
    from optiland.wavefront import OPD
    from optiland.psf import ScalarFFTPSF
    from optiland.mtf import ScalarFFTMTF

    w = d["wavelengths"][d["primary"]]["value"]
    sampling = int(options.get("sampling", 64))
    if sampling not in (32, 64, 128):
        raise ValueError("Choose 32, 64 or 128 pupil samples per axis.")
    test = lens.trace_generic(0.0, 0.0, 0.0, 0.5, w)
    outgoing = np.array([scalar(test.L), scalar(test.M), scalar(test.N)])
    before = np.array(
        [scalar(lens.surfaces.x[-2]), scalar(lens.surfaces.y[-2]), scalar(lens.surfaces.z[-2])]
    )
    Rlast, tlast = frames[-2]
    h = Rlast.T @ (before - tlast)
    v = Rlast.T @ outgoing
    if not np.all(np.isfinite(v)) or abs(v[1]) < 1e-10 or h[1] * v[1] >= 0:
        raise ValueError(
            "Scalar diffraction requires a converging image-space bundle, not an afocal or divergent system."
        )
    from optiland.utils import get_working_FNO

    working_fno = scalar(get_working_FNO(lens, (0.0, 0.0), w))
    if not np.isfinite(working_fno) or working_fno < 2 or working_fno >= 10000:
        raise ValueError(
            "This scalar diffraction path is restricted to working F/2 or slower. Faster systems require a validated vector diffraction model."
        )
    wf = OPD(
        lens,
        (0.0, 0.0),
        w,
        num_rays=sampling,
        distribution="uniform",
        strategy="chief_ray",
        remove_tilt=False,
    )
    wfdata = wf.get_data((0.0, 0.0), w)
    mask = np.isfinite(wfdata.opd) & (wfdata.intensity > 0)
    opd = wfdata.opd[mask]
    if len(opd) < 16:
        raise ValueError("Too few valid pupil samples for diffraction.")
    psf = ScalarFFTPSF(
        lens,
        (0.0, 0.0),
        w,
        num_rays=sampling,
        grid_size=sampling * 4,
        strategy="chief_ray",
        remove_tilt=False,
    )
    grid = np.array(psf.psf, copy=True)
    if not np.all(np.isfinite(grid)) or np.max(grid) <= 0:
        raise ValueError("PSF calculation returned an invalid or empty grid.")
    grid /= np.max(grid)
    # The returned PSF is the 128 x 128 window around the peak at the computed
    # pixel pitch (extentMicrons / 128). Taking every 2nd or 4th pixel instead
    # made the pitch as large as the Airy core.
    window = 128
    if grid.shape[0] > window or grid.shape[1] > window:
        peak = np.unravel_index(np.argmax(grid), grid.shape)
        row, column = (
            min(max(int(p) - window // 2, 0), max(n - window, 0)) for p, n in zip(peak, grid.shape)
        )
        grid = grid[row : row + window, column : column + window]
    extent_x, extent_y = psf._get_psf_units(grid)
    mtf = ScalarFFTMTF(
        lens, fields=[(0.0, 0.0)], wavelength=w, num_rays=sampling, grid_size=sampling * 4
    )
    return {
        "opd": {
            "x": np.asarray(wf.distribution.x)[mask],
            "y": np.asarray(wf.distribution.y)[mask],
            "values": opd,
            "rmsPistonRemoved": float(np.std(opd)),
            "pv": float(np.ptp(opd)),
        },
        "psf": grid,
        "extentMicrons": [scalar(extent_x), scalar(extent_y)],
        "mtf": {
            "frequencyT": mtf.freq_tang[0],
            "frequencyS": mtf.freq_sag[0],
            "tangential": mtf.mtf[0][0],
            "sagittal": mtf.mtf[0][1],
        },
        "sampling": sampling,
        "wavelength": w,
        "elapsedMs": (time.perf_counter() - start) * 1000,
        "assumptions": "Scalar far-field diffraction; on-axis, centered, image in air; primary wavelength; chief-ray reference sphere. Not physical-optics propagation. Sampling convergence must be checked.",
    }


def run_request(payload):
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        d = payload.get("design")
        action = payload["action"]
        if action == "trace":
            result = trace_design(d, payload.get("options", {}))
        elif action == "diffraction":
            result = diffraction(d, payload.get("options", {}))
        elif action == "materials":
            catalog = payload.get("catalog", "schott")
            result = {"catalog": catalog, "names": MaterialCatalog(catalog).list()}
        elif action == "inspect_material":
            material = resolve_material(payload["name"], d)
            if isinstance(material, str):
                raise ValueError("Select a catalogue glass.")
            result = {
                "name": payload["name"],
                "indices": [
                    {"wavelength": w["value"], "n": scalar(material.n(w["value"]))}
                    for w in d["wavelengths"]
                ],
            }
        else:
            raise ValueError("Unknown analysis request.")
        result["warnings"] = list(
            dict.fromkeys(
                str(w.message) for w in caught if not issubclass(w.category, DeprecationWarning)
            )
        )
        return json.dumps(safe(result), allow_nan=False)
