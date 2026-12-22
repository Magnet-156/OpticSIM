"""Incoherent polarization transport at bare real-index dielectric interfaces.
Pinned Optiland NSC overlay; NumPy only; split_depth=0; no scatter/coating.
No imported external state decoding. Source calls ledger.begin(bundle) per batch.
"""

import numpy as np
from optiland.nonsequential.components.refractive import RefractiveComponent
from optiland.nonsequential.rng import EventSlot


def outer(a, b):
    return a[:, :, None] * b[:, None, :]


def transverse_basis(d, n):
    s = np.cross(d, n)
    size = np.linalg.norm(s, axis=1)
    normal = size < 1e-13
    if normal.any():
        axis = np.eye(3)[np.argmin(np.abs(d[normal]), axis=1)]
        s[normal] = np.cross(d[normal], axis)
        size[normal] = np.linalg.norm(s[normal], axis=1)
    s /= size[:, None]
    return s, np.cross(s, d)


class PolarizationLedger:
    def reset_trace(self):
        self.surface_absorbed = 0.0

    def begin(self, rays, C=None):
        ids = np.asarray(rays.ray_id, dtype=np.int64)
        if ids.size == 0:
            raise ValueError("No rays to initialize.")
        self.first = int(ids.min())
        if not np.array_equal(ids, np.arange(self.first, self.first + len(ids))):
            raise ValueError("Birth ids must be contiguous and ascending.")
        d = np.asarray(rays.directions)
        if C is None:
            C = (np.eye(3)[None, :, :] - outer(d, d)) / 2
        self.C = np.broadcast_to(C, (len(ids), 3, 3)).astype(np.complex128).copy()
        self.beam_legs = np.zeros(len(ids), dtype=np.int64)

    def rows(self, ids):
        i = np.asarray(ids, dtype=np.int64) - self.first
        if np.any(i < 0) or np.any(i >= len(self.C)):
            raise ValueError("Unknown polarization lineage. Splitting is unsupported.")
        return i


def dielectric_branches(d, n_geom, n1, n2, C):
    """Return (direction, unnormalized coherency, branch power) for R and T."""
    d = np.asarray(d, dtype=float)
    n = np.asarray(n_geom, dtype=float)
    dot = np.sum(d * n, axis=1)
    ci = np.clip(np.abs(dot), 0, 1)
    nf = np.where((dot < 0)[:, None], n, -n)
    eta = n1 / n2
    sin2 = eta * eta * np.maximum(0, 1 - ci * ci)
    ct = np.sqrt((1 - sin2).astype(complex))
    rs = (n1 * ci - n2 * ct) / (n1 * ci + n2 * ct)
    rp = (n2 * ci - n1 * ct) / (n2 * ci + n1 * ct)
    # Equal-index tangential incidence has removable 0/0.
    matched = np.abs(n1 - n2) < 1e-14
    rs = np.where(matched, 0, rs)
    rp = np.where(matched, 0, rp)
    tir = sin2 > 1
    dr = d - 2 * dot[:, None] * n
    dt = eta[:, None] * d + (eta * ci - ct.real)[:, None] * nf
    dt /= np.maximum(np.linalg.norm(dt, axis=1), 1e-300)[:, None]
    s, pi = transverse_basis(d, n)
    Iss = np.einsum("ni,nij,nj->n", s, C, s).real
    Ipp = np.einsum("ni,nij,nj->n", pi, C, pi).real
    Isp = np.einsum("ni,nij,nj->n", s, C, pi)

    def branch(direction, as_, ap):
        po = np.cross(s, direction)
        aa = Iss * np.abs(as_) ** 2
        bb = Ipp * np.abs(ap) ** 2
        ab = Isp * as_ * np.conj(ap)
        Cout = (
            aa[:, None, None] * outer(s, s)
            + bb[:, None, None] * outer(po, po)
            + ab[:, None, None] * outer(s, po)
            + np.conj(ab)[:, None, None] * outer(po, s)
        )
        power = np.clip(aa + bb, 0, 1)
        return direction, Cout, power

    ts = np.sqrt(np.maximum(0, 1 - np.abs(rs) ** 2))
    tp = np.sqrt(np.maximum(0, 1 - np.abs(rp) ** 2))
    ts = np.where(tir, 0, ts)
    tp = np.where(tir, 0, tp)
    return branch(dr, rs, rp), branch(dt, ts, tp), tir


class _ForcedDraw:
    def __init__(self, reflect):
        self.reflect = reflect

    def uniform(self, ray_id, bounce, event_slot, offset=0):
        if event_slot != EventSlot.FRESNEL_BRANCH or offset != 0:
            raise ValueError("Unexpected scattering/random event.")
        # Upstream clips its scalar probability strictly inside (0,1).
        return np.where(self.reflect, 0.0, 1.0)


class PolarizedRefractiveComponent(RefractiveComponent):
    def interact(
        self, rays, t, normals, hit_mask, rng, bsdf_ir, n_geom, sampling=None, forced_branch=None
    ):
        if self.coating is not None or self.bsdf is not None or bsdf_ir.kind != "none":
            raise ValueError("Only bare specular dielectric interfaces are supported.")
        if sampling is not None and (
            sampling.split_depth != 0 or sampling.reflect_prob != "fresnel"
        ):
            raise ValueError("Polarization requires split_depth=0 and Fresnel sampling.")
        mask = np.asarray(hit_mask, dtype=bool)
        idx = np.flatnonzero(mask)
        if not len(idx):
            return
        d = np.asarray(rays.directions)[idx].copy()
        ng = np.asarray(n_geom)[idx]
        wl = np.asarray(rays.wavelength)[idx]
        nf = np.broadcast_to(np.asarray(self.material_front.n(wl)), wl.shape)
        nb = np.broadcast_to(np.asarray(self.material_back.n(wl)), wl.shape)
        into = np.sum(d * ng, axis=1) > 0
        n1 = np.where(into, nf, nb)
        n2 = np.where(into, nb, nf)
        ids = np.asarray(rays.ray_id)[idx]
        rows = self.ledger.rows(ids)
        R, T, tir = dielectric_branches(d, ng, n1, n2, self.ledger.C[rows])
        survival = np.ones(len(idx))
        evaluator = getattr(self, "coat_evaluator", None)
        if evaluator is not None:
            # The volume resolver can supply the physical coating-side choice
            # at a cemented interface independently of its refractive indices.
            reverse = getattr(self, "reverse_layers", None)
            if reverse is None:
                reverse = ~into
            else:
                reverse = np.asarray(reverse, dtype=bool)
                if reverse.ndim and reverse.shape == (rays.num_rays,):
                    reverse = reverse[idx]
                reverse = np.broadcast_to(reverse, into.shape)
            coefficients = evaluator(
                wl, np.clip(np.abs(np.sum(d * ng, axis=1)), 0, 1), n1, n2, reverse
            )
            R, T, absorption = coherency_branches(d, ng, self.ledger.C[rows], n1, n2, coefficients)
            survival = R[2] + T[2]
            if (
                np.any(~np.isfinite(survival))
                or np.any(survival < 0)
                or np.any(survival > 1 + 1e-10)
            ):
                raise ValueError("Non-passive coating interaction.")
            survival = np.clip(survival, 0, 1)
            self.ledger.surface_absorbed = getattr(self.ledger, "surface_absorbed", 0.0) + float(
                np.sum(np.asarray(rays.flux)[idx] * (1 - survival))
            )
        if forced_branch is None:
            u = rng.uniform(ids, np.asarray(rays.bounce)[idx], EventSlot.FRESNEL_BRANCH)
            probability = np.divide(R[2], survival, out=np.zeros_like(survival), where=survival > 0)
            reflect = u < probability
            outgoing_flux = np.asarray(rays.flux)[idx] * survival
        else:
            if forced_branch not in ("reflect", "transmit"):
                raise ValueError("Unknown branch.")
            reflect = np.full(len(idx), forced_branch == "reflect")
            outgoing_flux = np.asarray(rays.flux)[idx] * np.where(reflect, R[2], T[2])
        Cout = np.where(reflect[:, None, None], R[1], T[1])
        power = np.where(reflect, R[2], T[2])
        direction = np.where(reflect[:, None], R[0], T[0])
        valid = power > 1e-300
        Cnorm = np.zeros_like(Cout)
        Cnorm[valid] = Cout[valid] / power[valid, None, None]
        # Let pinned upstream implementation keep position, wavelength-index,
        # extinction coefficient and diagnostic medium-stack behavior intact.
        # Its scalar sampling weight is replaced with the unit-weight,
        # polarization-dependent roulette chosen above.
        observer = getattr(self.ledger, "reflection_observer", None)
        if observer is not None:
            planar = getattr(self, "beam_planar", False)
            oblique = planar & (np.sum(np.abs(ng) > 1e-8, axis=1) > 1)
            take = (reflect | oblique) & valid & (outgoing_flux > 0)
            guiding = getattr(self, "beam_guiding", False) & (
                np.asarray(getattr(self, "_owner_before", np.full(rays.num_rays, -1)))[idx]
                == getattr(self, "volume_id", None)
            )
            points = np.asarray(rays.positions)[idx] + np.asarray(t)[idx, None] * d
            observer(
                self.name,
                np.asarray(rays.ray_id)[idx][take],
                points[take],
                d[take],
                direction[take],
                ng[take],
                outgoing_flux[take],
                planar,
                guiding[take],
                reflect[take],
                np.asarray(rays.flux)[idx][take],
            )
        full_reflect = np.zeros(rays.num_rays, dtype=bool)
        full_reflect[idx] = reflect
        super().interact(
            rays,
            t,
            normals,
            hit_mask,
            _ForcedDraw(full_reflect),
            bsdf_ir,
            n_geom,
            sampling=None,
            forced_branch=None,
        )
        rays.flux[idx] = outgoing_flux
        rays.L[idx] = direction[:, 0]
        rays.M[idx] = direction[:, 1]
        rays.N[idx] = direction[:, 2]
        rays.alive[idx[~valid]] = False
        self.ledger.C[rows] = Cnorm


from optiland.nonsequential.components.reflective import ReflectiveComponent
from optiland.nonsequential.components.absorbing import AbsorbingComponent


class PolarizedIdealMirrorComponent(ReflectiveComponent):
    """Unit-reflectance perfect-electric-conductor convention only.
    For surface normal n, H=I-2nn^T, d_out=H d_in and E_out=-H E_in.
    The common minus sign cancels in C_out=H C_in H^T.
    Does not model real metal coatings or unspecified mirror phase shifts.
    """

    def interact(
        self, rays, t, normals, hit_mask, rng, bsdf_ir, n_geom, sampling=None, forced_branch=None
    ):
        if (
            self.bsdf is not None
            or bsdf_ir.kind != "none"
            or not isinstance(self.reflectance, (int, float, np.floating))
            or float(self.reflectance) != 1
        ):
            raise ValueError("Only uncoated unit-reflectance ideal PEC mirrors are supported.")
        idx = np.flatnonzero(np.asarray(hit_mask, dtype=bool))
        if not len(idx):
            return
        rows = self.ledger.rows(np.asarray(rays.ray_id)[idx])
        n = np.asarray(normals)[idx]
        H = np.eye(3)[None] - 2 * outer(n, n)
        C = np.einsum("nij,njk,nlk->nil", H, self.ledger.C[rows], H)
        observer = getattr(self.ledger, "reflection_observer", None)
        if observer is not None:
            d = np.asarray(rays.directions)[idx]
            points = np.asarray(rays.positions)[idx] + np.asarray(t)[idx, None] * d
            positive = np.asarray(rays.flux)[idx] > 0
            observer(
                self.name,
                np.asarray(rays.ray_id)[idx][positive],
                points[positive],
                d[positive],
                np.einsum("nij,nj->ni", H, d)[positive],
                n[positive],
                np.asarray(rays.flux)[idx][positive],
                getattr(self, "beam_planar", False),
                np.zeros(np.sum(positive), bool),
                np.ones(np.sum(positive), bool),
                np.asarray(rays.flux)[idx][positive],
            )
        super().interact(rays, t, normals, hit_mask, rng, bsdf_ir, n_geom, sampling, forced_branch)
        self.ledger.C[rows] = C


def install_coherency(scene, ledger):
    """Adapt live pure-Python components without changing pinned geometry/state code.
    Must be paired with ledger.begin(rays) in the source generate method.
    Explicitly rejected if any component has unsupported optical interactions.
    """
    if scene.sampling_policy.split_depth != 0 or scene.sampling_policy.reflect_prob != "fresnel":
        raise ValueError("Coherency transport requires Fresnel roulette without split children.")
    for c in scene.surfaces:
        if isinstance(c, RefractiveComponent):
            if c.bsdf is not None or c.coating is not None:
                raise ValueError("Coated/scattering dielectric not supported.")
            c.__class__ = PolarizedRefractiveComponent
            c.ledger = ledger
        elif isinstance(c, ReflectiveComponent):
            if (
                c.bsdf is not None
                or not isinstance(c.reflectance, (int, float, np.floating))
                or float(c.reflectance) != 1
            ):
                raise ValueError("Non-ideal/scattering mirror not supported.")
            c.__class__ = PolarizedIdealMirrorComponent
            c.ledger = ledger
        elif not isinstance(c, AbsorbingComponent):
            raise ValueError("Unsupported polarization interaction.")
