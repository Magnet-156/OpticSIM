#pragma once
#include "nsc_fast.hpp"

// First-order isotropic Raman conversion in homogeneous optical solids.
// Each optic uses a separate grid in its own local frame. Both pump and
// reciprocal tracks come from the physical scene, including re-entries.
namespace optical_fast::raman {

inline double phi1_neg_exact(double x) {
    // (1 - exp(-x)) / x for x >= 0. Exact to <2.5e-14 for x <= 0.125.
    if (x <= 0.125) {
        return 1.0 - x * (0.5 - x * ((1.0 / 6.0) - x * ((1.0 / 24.0) - x * ((1.0 / 120.0) - x * (1.0 / 720.0)))));
    }
    return -std::expm1(-x) / x;
}

struct GlassGrid {
    struct Volume {
        const Solid *solid;
        Vec3 low, pitch, inv_pitch;
        int offset;
        bool identity_R;
    };
    int nx = 0, nz = 0, size = 0;
    std::vector<Volume> volumes;
    std::vector<int> solid_to_vol;
    std::vector<double> inverseVolume;

    static Vec3 dimensions(const Solid &s, Vec3 &low) {
        double x, y, z0 = 0, z1;
        switch (s.kind) {
        case SolidKind::Box:
            x = s.half_x;
            y = s.half_y;
            z1 = s.height;
            break;
        case SolidKind::Cylinder:
            x = y = std::max(s.r0, s.r1);
            z1 = s.height;
            break;
        case SolidKind::Sphere:
            x = y = z1 = s.radius;
            z0 = -z1;
            break;
        case SolidKind::Lens:
        case SolidKind::Cylindrical:
            x = s.kind == SolidKind::Lens ? s.radius : s.half_x;
            y = s.kind == SolidKind::Lens ? s.radius : s.half_y;
            z0 = s.front.zmin;
            z1 = s.thickness + s.back.zmax;
            break;
        default:
            throw std::runtime_error("Glass Raman requires a lens, block or solid sphere.");
        }
        low = {-x, -y, z0};
        return {2 * x, 2 * y, z1 - z0};
    }

    // Exact local axial interval at (x,y). Integrate its intersection with
    // each voxel so a curved surface is not diluted by the surrounding air.
    static bool column(const Solid &s, double x, double y, double &lo, double &hi) {
        double q = x * x + y * y;
        switch (s.kind) {
        case SolidKind::Box:
            lo = 0;
            hi = s.height;
            return true;
        case SolidKind::Cylinder: {
            const double r = std::sqrt(q);
            lo = 0;
            hi = s.height;
            if (r >= std::max(s.r0, s.r1))
                return false;
            if (r > s.r0)
                lo = s.height * (r - s.r0) / (s.r1 - s.r0);
            else if (r > s.r1)
                hi = s.height * (r - s.r0) / (s.r1 - s.r0);
            return true;
        }
        case SolidKind::Sphere:
            if (q >= s.radius * s.radius)
                return false;
            hi = std::sqrt(s.radius * s.radius - q);
            lo = -hi;
            return true;
        case SolidKind::Lens:
        case SolidKind::Cylindrical:
            if (s.kind == SolidKind::Cylindrical)
                q = y * y;
            else if (q >= s.radius * s.radius)
                return false;
            lo = sag_q(s.front, q);
            hi = s.thickness + sag_q(s.back, q);
            return true;
        default:
            return false;
        }
    }

    void prepare(const Scene &scene, const Json &objects, int grid) {
        volumes.clear();
        solid_to_vol.clear();
        inverseVolume.clear();
        nx = nz = size = 0;
        if (objects.empty())
            return;
        // Bound both per-batch fields together to about 64 MiB for 16
        // batches. Retain the requested transverse resolution for 1–4 optics.
        nx = grid;
        while (nx > 8 && nx * nx * (nx / 4) * objects.size() > 262144)
            --nx;
        nz = nx / 4;
        size = nx * nx * nz;
        inverseVolume.assign(size * objects.size(), 0.0);
        int max_id = 0;
        for (const auto &s : scene.solids)
            max_id = std::max(max_id, s.id);
        solid_to_vol.assign(size_t(max_id) + 1, -1);

        for (const auto &obj : objects) {
            const int id = obj.at("object");
            auto it = std::find_if(scene.solids.begin(), scene.solids.end(),
                                   [id](const Solid &s) { return s.id == id; });
            if (it == scene.solids.end())
                throw std::runtime_error("Missing glass volume for object " + std::to_string(id));
            Vec3 low;
            const Vec3 extent = dimensions(*it, low);
            const Vec3 h{extent.x / nx, extent.y / nx, extent.z / nz};
            if (!(h.x > 0 && h.y > 0 && h.z > 0))
                throw std::runtime_error("Invalid glass volume dimensions.");
            const Vec3 inv_h{1.0 / h.x, 1.0 / h.y, 1.0 / h.z};
            const int vol_idx = int(volumes.size());
            const int offset = vol_idx * size;
            volumes.push_back({&*it, low, h, inv_h, offset, is_identity_mat(it->R)});
            if (id >= 0 && size_t(id) < solid_to_vol.size())
                solid_to_vol[size_t(id)] = vol_idx;

            if (it->kind == SolidKind::Box) {
                const double cell_vol = h.x * h.y * h.z;
                std::fill(inverseVolume.begin() + offset, inverseVolume.begin() + offset + size, cell_vol);
                continue;
            }
            const int sub = 8;
            const double area = h.x * h.y / (sub * sub);
            auto add_column_to_cell = [&](int ix, int iy, double lo, double hi) {
                int z_lo = std::clamp(int(std::floor((lo - low.z) * inv_h.z)), 0, nz - 1);
                int z_hi = std::clamp(int(std::ceil((hi - low.z) * inv_h.z)) - 1, 0, nz - 1);
                const int xy = iy * nx + ix;
                for (int z = z_lo; z <= z_hi; z++) {
                    const double z0 = low.z + h.z * z;
                    const double dz = std::min(z0 + h.z, hi) - std::max(z0, lo);
                    if (dz > 0)
                        inverseVolume[offset + z * nx * nx + xy] += area * dz;
                }
            };

            if (it->kind == SolidKind::Cylindrical) {
                // Depends only on y; integrate 1D profile and broadcast across ix.
                std::vector<double> col(size_t(nx) * nz, 0.0);
                const double strip_area = h.x * h.y / sub;
                for (int iy = 0; iy < nx; iy++) {
                    for (int sy = 0; sy < sub; sy++) {
                        const double y = low.y + h.y * (iy + (sy + .5) / sub);
                        double lo, hi;
                        if (!column(*it, 0.0, y, lo, hi))
                            continue;
                        int z_lo = std::clamp(int(std::floor((lo - low.z) * inv_h.z)), 0, nz - 1);
                        int z_hi = std::clamp(int(std::ceil((hi - low.z) * inv_h.z)) - 1, 0, nz - 1);
                        for (int z = z_lo; z <= z_hi; z++) {
                            const double z0 = low.z + h.z * z;
                            const double dz = std::min(z0 + h.z, hi) - std::max(z0, lo);
                            if (dz > 0)
                                col[size_t(z) * nx + iy] += strip_area * dz;
                        }
                    }
                }
                for (int z = 0; z < nz; z++) {
                    for (int iy = 0; iy < nx; iy++) {
                        const double v = col[size_t(z) * nx + iy];
                        if (v > 0) {
                            double *row = &inverseVolume[offset + (z * nx + iy) * nx];
                            std::fill(row, row + nx, v);
                        }
                    }
                }
            } else {
                // Radial symmetry in (x^2 + y^2) for Lens, Cylinder, Sphere: compute one octant/quadrant.
                const int half_n = (nx + 1) / 2;
                for (int iy = 0; iy < half_n; iy++) {
                    const int my = nx - 1 - iy;
                    for (int ix = iy; ix < half_n; ix++) {
                        const int mx = nx - 1 - ix;
                        for (int sy = 0; sy < sub; sy++) {
                            const double y = low.y + h.y * (iy + (sy + .5) / sub);
                            for (int sx = 0; sx < sub; sx++) {
                                const double x = low.x + h.x * (ix + (sx + .5) / sub);
                                double lo, hi;
                                if (!column(*it, x, y, lo, hi))
                                    continue;
                                add_column_to_cell(ix, iy, lo, hi);
                            }
                        }
                        // Mirror exact voxel volumes to symmetric cells.
                        for (int z = 0; z < nz; z++) {
                            const int zoff = offset + z * nx * nx;
                            const double v = inverseVolume[zoff + iy * nx + ix];
                            if (v <= 0)
                                continue;
                            inverseVolume[zoff + iy * nx + mx] = v;
                            inverseVolume[zoff + my * nx + ix] = v;
                            inverseVolume[zoff + my * nx + mx] = v;
                            if (ix != iy) {
                                inverseVolume[zoff + ix * nx + iy] = v;
                                inverseVolume[zoff + ix * nx + my] = v;
                                inverseVolume[zoff + mx * nx + iy] = v;
                                inverseVolume[zoff + mx * nx + my] = v;
                            }
                        }
                    }
                }
            }
        }
        for (auto &v : inverseVolume)
            if (v > 0)
                v = 1.0 / v;
    }

    // Walk the exact segment between successive optical events. Split the
    // Beer–Lambert integral at voxel faces, conserving total track weight.
    void deposit(std::vector<double> &field, int id, Vec3 pos, Vec3 dir, double flux, double k,
                 double wavelength, double length) const {
        if (id < 0 || size_t(id) >= solid_to_vol.size())
            return;
        const int vol_idx = solid_to_vol[size_t(id)];
        if (vol_idx < 0)
            return;
        const auto &vol = volumes[size_t(vol_idx)];
        const auto &s = *vol.solid;
        const Vec3 rel = vsub(pos, s.origin);
        const Vec3 p = vsub(vol.identity_R ? rel : to_local(rel, s.R), vol.low);
        const Vec3 d = vol.identity_R ? dir : to_local(dir, s.R);
        const Vec3 h = vol.pitch;
        const Vec3 inv_h = vol.inv_pitch;

        int cx = std::clamp(int(p.x * inv_h.x), 0, nx - 1);
        int cy = std::clamp(int(p.y * inv_h.y), 0, nx - 1);
        int cz = std::clamp(int(p.z * inv_h.z), 0, nz - 1);
        const double ex = p.x + d.x * length;
        const double ey = p.y + d.y * length;
        const double ez = p.z + d.z * length;
        const double mu = k > 0.0 ? 4000.0 * physics::PI * k / wavelength : 0.0;

        // Single-voxel fast path.
        if (ex >= cx * h.x && ex <= (cx + 1) * h.x && ey >= cy * h.y && ey <= (cy + 1) * h.y &&
            ez >= cz * h.z && ez <= (cz + 1) * h.z) {
            const double val = mu > 0.0 ? flux * length * phi1_neg_exact(mu * length) : flux * length;
            field[vol.offset + (cz * nx + cy) * nx + cx] += val;
            return;
        }

        const int sx = d.x < 0.0 ? -1 : 1, sy = d.y < 0.0 ? -1 : 1, sz = d.z < 0.0 ? -1 : 1;
        const double inv_dx = d.x == 0.0 ? 0.0 : 1.0 / d.x;
        const double inv_dy = d.y == 0.0 ? 0.0 : 1.0 / d.y;
        const double inv_dz = d.z == 0.0 ? 0.0 : 1.0 / d.z;
        double tx = d.x == 0.0 ? INF : ((cx + (sx > 0)) * h.x - p.x) * inv_dx;
        double ty = d.y == 0.0 ? INF : ((cy + (sy > 0)) * h.y - p.y) * inv_dy;
        double tz = d.z == 0.0 ? INF : ((cz + (sz > 0)) * h.z - p.z) * inv_dz;
        const double dtx = d.x == 0.0 ? INF : h.x * std::abs(inv_dx);
        const double dty = d.y == 0.0 ? INF : h.y * std::abs(inv_dy);
        const double dtz = d.z == 0.0 ? INF : h.z * std::abs(inv_dz);

        double *__restrict__ f = field.data() + vol.offset;
        const int stride_y = nx, stride_z = nx * nx;
        int idx = cz * stride_z + cy * stride_y + cx;
        double paid = 0.0;

        if (mu == 0.0) {
            for (;;) {
                int a;
                double tnext;
                if (tx < ty) {
                    if (tx < tz) { a = 0; tnext = tx; }
                    else         { a = 2; tnext = tz; }
                } else {
                    if (ty < tz) { a = 1; tnext = ty; }
                    else         { a = 2; tnext = tz; }
                }
                const bool oob = (a == 0) ? (cx + sx < 0 || cx + sx >= nx)
                               : (a == 1) ? (cy + sy < 0 || cy + sy >= nx)
                                          : (cz + sz < 0 || cz + sz >= nz);
                const bool last = tnext >= length || oob;
                const double t = last ? length : std::max(0.0, tnext);
                const double sum = flux * t;
                f[idx] += sum - paid;
                if (last) break;
                paid = sum;
                if (a == 0) { tx += dtx; cx += sx; idx += sx; }
                else if (a == 1) { ty += dty; cy += sy; idx += sy * stride_y; }
                else { tz += dtz; cz += sz; idx += sz * stride_z; }
            }
        } else {
            for (;;) {
                int a;
                double tnext;
                if (tx < ty) {
                    if (tx < tz) { a = 0; tnext = tx; }
                    else         { a = 2; tnext = tz; }
                } else {
                    if (ty < tz) { a = 1; tnext = ty; }
                    else         { a = 2; tnext = tz; }
                }
                const bool oob = (a == 0) ? (cx + sx < 0 || cx + sx >= nx)
                               : (a == 1) ? (cy + sy < 0 || cy + sy >= nx)
                                          : (cz + sz < 0 || cz + sz >= nz);
                const bool last = tnext >= length || oob;
                const double t = last ? length : std::max(0.0, tnext);
                const double sum = flux * t * phi1_neg_exact(mu * t);
                f[idx] += sum - paid;
                if (last) break;
                paid = sum;
                if (a == 0) { tx += dtx; cx += sx; idx += sx; }
                else if (a == 1) { ty += dty; cy += sy; idx += sy * stride_y; }
                else { tz += dtz; cz += sz; idx += sz * stride_z; }
            }
        }
    }
};
} // namespace optical_fast::raman
