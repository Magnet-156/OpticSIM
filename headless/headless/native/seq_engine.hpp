#pragma once
// High-performance native C++17 sequential ray tracer for Optical Workbench headless.
// Exact IEEE-754 float64 implementation of Optiland 0.6.2 sequential physics
// (compile with -ffp-contract=off, no -ffast-math):
// - Paraxial trace (EPL, entrance_pupil_z, EPD, f2, F2, bfl, fno)
// - Hexapolar and Gaussian quadrature (Gauss-Legendre) pupil sampling
// - Paraxial ray aiming (angle and object-height fields, infinite and finite objects)
// - STANDARD, EVENASPH, ODDASPHE, IRREGULA, and COORDBRK surfaces
// - Circular, rectangular, and elliptical physical apertures
// - Exact intersection & sag validation (matching bridge.py::check_intersections)
// - Both metrics-only (seq_merit + DLS residuals) and full trace outputs (bit-identical)
#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <limits>
#include <numeric>
#include <stdexcept>
#include <string>
#include <vector>

namespace optical_seq {

constexpr double PI = 3.141592653589793238462643383279502884;
constexpr double INF = std::numeric_limits<double>::infinity();
constexpr double QNAN = std::numeric_limits<double>::quiet_NaN();

enum class SurfType : int { Standard = 0, EvenAsphere = 1, OddAsphere = 2, Irregular = 3 };
enum class ApType : int { None = 0, Circular = 1, Rectangular = 2, Elliptical = 3 };
enum class SysApType : int { EPD = 0, ImageFNO = 1, ObjectNA = 2 };

struct Vec3 {
    double x = 0.0, y = 0.0, z = 0.0;
};

struct Mat3 {
    double m[9] = {1, 0, 0, 0, 1, 0, 0, 0, 1};
    inline double operator()(int r, int c) const { return m[3 * r + c]; }
};

inline bool is_identity(const Mat3& R) {
    return R.m[0] == 1.0 && R.m[1] == 0.0 && R.m[2] == 0.0 &&
           R.m[3] == 0.0 && R.m[4] == 1.0 && R.m[5] == 0.0 &&
           R.m[6] == 0.0 && R.m[7] == 0.0 && R.m[8] == 1.0;
}

inline Vec3 mat_mul_vec(const Mat3& R, Vec3 v) {
    return {
        R.m[0] * v.x + R.m[1] * v.y + R.m[2] * v.z,
        R.m[3] * v.x + R.m[4] * v.y + R.m[5] * v.z,
        R.m[6] * v.x + R.m[7] * v.y + R.m[8] * v.z,
    };
}

inline Vec3 mat_t_mul_vec(const Mat3& R, Vec3 v) {
    return {
        R.m[0] * v.x + R.m[3] * v.y + R.m[6] * v.z,
        R.m[1] * v.x + R.m[4] * v.y + R.m[7] * v.z,
        R.m[2] * v.x + R.m[5] * v.y + R.m[8] * v.z,
    };
}

struct SeqSurface {
    int original_index = 0;
    SurfType type = SurfType::Standard;
    double radius = INF;
    double conic = 0.0;
    double thickness = 0.0;
    double semi_diameter = 0.0;
    bool is_stop = false;
    bool is_mirror = false;
    std::string material_name;
    Vec3 origin{};
    Mat3 R{};
    bool identity_R = true;
    ApType ap_type = ApType::None;
    double ap_p0 = 0.0, ap_p1 = 0.0; // circular: r_min, r_max; rect/ellip: hx, hy
    std::array<double, 16> coeffs{};
    int n_coeffs = 0;
    // Irregular surface params (in mm / rad)
    double rmax = 1.0, zs = 0.0, za = 0.0, zc = 0.0, sin_theta = 0.0, cos_theta = 1.0;
    double tol = 1e-10;
    int max_iter = 100;
    // Refractive index after this surface for each wavelength (including primary)
    std::vector<double> n_post;
};

struct SeqField {
    double x = 0.0, y = 0.0, weight = 1.0;
};

struct SeqWavelength {
    double value = 0.5875618;
    double weight = 1.0;
};

struct SeqSystem {
    std::vector<SeqSurface> surfaces; // includes object (0) .. image (N-1)
    std::vector<SeqField> fields;
    std::vector<SeqWavelength> wavelengths;
    int primary_wl = 0;
    int field_type = 0; // 0 = angle (deg), 1 = object_height (mm)
    SysApType sys_ap_type = SysApType::EPD;
    double sys_ap_value = 10.0; // mm for EPD, raw for FNO/NA
    bool centered = true;
    int stop_index = 1;
    int mirror_count = 0;
    double max_field = 1.0;
    double unit_scale = 1.0;
};

// Exact Gauss-Legendre nodes and weights on [-1, 1] matching numpy.polynomial.legendre.leggauss.
inline void leggauss(int n, std::vector<double>& x, std::vector<double>& w) {
    x.resize(n);
    w.resize(n);
    const int m = (n + 1) / 2;
    for (int i = 0; i < m; ++i) {
        double z = std::cos(PI * (double(i + 1) - 0.25) / (double(n) + 0.5));
        double pp = 0.0;
        for (int iter = 0; iter < 64; ++iter) {
            double p1 = 1.0, p2 = 0.0;
            for (int j = 1; j <= n; ++j) {
                double p3 = p2;
                p2 = p1;
                p1 = ((2.0 * j - 1.0) * z * p2 - (j - 1.0) * p3) / double(j);
            }
            pp = double(n) * (z * p1 - p2) / (z * z - 1.0);
            double dz = p1 / pp;
            z -= dz;
            if (std::abs(dz) <= 1e-16) break;
        }
        x[i] = -z;
        x[n - 1 - i] = z;
        double wi = 2.0 / ((1.0 - z * z) * pp * pp);
        w[i] = wi;
        w[n - 1 - i] = wi;
    }
}

inline double np_pairwise_sum(const double* a, size_t n) {
    // Matches NumPy's pairwise_sum_DOUBLE (PW_BLOCKSIZE = 128, 8-way leaf unroll).
    if (n == 0) return 0.0;
    if (n < 8) {
        double res = 0.0;
        for (size_t i = 0; i < n; ++i) res += a[i];
        return res;
    }
    if (n <= 128) {
        double r0 = a[0], r1 = a[1], r2 = a[2], r3 = a[3];
        double r4 = a[4], r5 = a[5], r6 = a[6], r7 = a[7];
        size_t i = 8;
        for (; i + 8 <= n; i += 8) {
            r0 += a[i];
            r1 += a[i + 1];
            r2 += a[i + 2];
            r3 += a[i + 3];
            r4 += a[i + 4];
            r5 += a[i + 5];
            r6 += a[i + 6];
            r7 += a[i + 7];
        }
        double res = ((r0 + r1) + (r2 + r3)) + ((r4 + r5) + (r6 + r7));
        for (; i < n; ++i) res += a[i];
        return res;
    }
    const size_t n2 = (n / 2) - ((n / 2) % 8);
    return np_pairwise_sum(a, n2) + np_pairwise_sum(a + n2, n - n2);
}

inline void make_hexapolar_pupil(int rings, std::vector<double>& px, std::vector<double>& py) {
    const int total = 1 + 3 * rings * (rings + 1);
    px.clear();
    py.clear();
    px.reserve(total);
    py.reserve(total);
    px.push_back(0.0);
    py.push_back(0.0);
    // Exact NumPy np.linspace(0, 1, rings + 1) and np.linspace(0, 2*pi, n_theta + 1)[:-1]
    const double r_step = 1.0 / double(rings);
    for (int i = 0; i < rings; ++i) {
        const double r = (i + 1 == rings) ? 1.0 : (double(i + 1) * r_step);
        const int n_theta = 6 * (i + 1);
        const double th_step = (2.0 * PI) / double(n_theta);
        for (int j = 0; j < n_theta; ++j) {
            const double th = double(j) * th_step;
            px.push_back(r * std::cos(th));
            py.push_back(r * std::sin(th));
        }
    }
}

inline void make_gaussian_pupil(int radial, int arms, std::vector<double>& px, std::vector<double>& py, std::vector<double>& q) {
    std::vector<double> gx, gw;
    leggauss(radial, gx, gw);
    const int total = radial * arms;
    px.resize(total);
    py.resize(total);
    q.resize(total);
    std::vector<double> ct(arms), st(arms);
    for (int a = 0; a < arms; ++a) {
        const double th = 2.0 * PI * (double(a) + 0.5) / double(arms);
        ct[a] = std::cos(th);
        st[a] = std::sin(th);
    }
    for (int r = 0; r < radial; ++r) {
        const double rho = std::sqrt((gx[r] + 1.0) * 0.5);
        const double w = gw[r] * 0.5 / double(arms);
        for (int a = 0; a < arms; ++a) {
            const int idx = r * arms + a;
            px[idx] = rho * ct[a];
            py[idx] = rho * st[a];
            q[idx] = w;
        }
    }
}

// Exact copy of Optiland ParaxialRayTracer.trace_generic.
inline void paraxial_trace_generic(
    const SeqSystem& sys, double y0, double u0, double z0, int wl_idx,
    bool reverse, int skip, std::vector<double>& heights, std::vector<double>& slopes) {
    const int N = int(sys.surfaces.size());
    std::vector<double> R(N), n(N), pos(N);
    std::vector<bool> is_obj(N, false), is_mir(N, false);
    for (int k = 0; k < N; ++k) {
        R[k] = sys.surfaces[k].radius;
        n[k] = sys.surfaces[k].n_post[wl_idx];
        pos[k] = sys.surfaces[k].origin.z;
        is_obj[k] = (k == 0);
        is_mir[k] = sys.surfaces[k].is_mirror;
    }
    if (reverse) {
        std::vector<double> Rr(N), nr(N), posr(N);
        std::vector<bool> objr(N), mirr(N);
        // n = roll(n, shift=1), then flip(n) -> nr[k] = n[(N - 2 - k + N) % N]
        std::vector<double> n_roll(N);
        n_roll[0] = n[N - 1];
        for (int k = 1; k < N; ++k) n_roll[k] = n[k - 1];
        for (int k = 0; k < N; ++k) {
            Rr[k] = -R[N - 1 - k];
            nr[k] = n_roll[N - 1 - k];
            posr[k] = pos[N - 1] - pos[N - 1 - k];
            objr[k] = is_obj[N - 1 - k];
            mirr[k] = is_mir[N - 1 - k];
        }
        R.swap(Rr);
        n.swap(nr);
        pos.swap(posr);
        is_obj.swap(objr);
        is_mir.swap(mirr);
    }

    double y = y0, u = u0, z = z0;
    heights.clear();
    slopes.clear();
    heights.reserve(N);
    slopes.reserve(N);
    for (int k = skip; k < N; ++k) {
        if (is_obj[k]) {
            heights.push_back(y);
            slopes.push_back(u);
            continue;
        }
        const double t = pos[k] - z;
        z = pos[k];
        y = y + t * u;
        if (is_mir[k]) {
            u = -u - 2.0 * y / R[k];
        } else {
            const double dn = (k == 0) ? 0.0 : (n[k] - n[k - 1]);
            const double pwr = dn / R[k];
            const double n_prev = (k == 0) ? n[0] : n[k - 1];
            u = (n_prev * u - y * pwr) / n[k];
        }
        heights.push_back(y);
        slopes.push_back(u);
    }
}

struct ParaxialData {
    double epl = 0.0;
    double epl_global = 0.0;
    double epd = 0.0;
    double f2 = QNAN;
    double F2 = QNAN;
    bool has_efl = false;
    double efl = QNAN, bfl = QNAN, fno = QNAN;
    bool has_fno = false;
};

inline ParaxialData compute_paraxial(const SeqSystem& sys) {
    ParaxialData p;
    const int wl = sys.primary_wl;
    const int N = int(sys.surfaces.size());
    std::vector<double> yh, uh;

    // EPL
    if (sys.stop_index == 1) {
        p.epl = 0.0;
    } else {
        const double z0 = sys.surfaces[N - 1].origin.z - sys.surfaces[sys.stop_index].origin.z;
        paraxial_trace_generic(sys, 0.0, 0.1, z0, wl, true, N - sys.stop_index, yh, uh);
        p.epl = yh.back() / uh.back();
    }
    p.epl_global = p.epl + sys.surfaces[1].origin.z;

    // f2 and F2
    {
        const double z_start = sys.surfaces[1].origin.z - 1.0;
        paraxial_trace_generic(sys, 1.0, 0.0, z_start, wl, false, 0, yh, uh);
        if (!uh.empty() && uh.back() != 0.0) {
            p.f2 = -yh.front() / uh.back();
            p.F2 = -yh.back() / uh.back();
        }
    }

    // EPD
    if (sys.sys_ap_type == SysApType::EPD) {
        p.epd = sys.sys_ap_value;
    } else if (sys.sys_ap_type == SysApType::ImageFNO) {
        const double f2_signed = (sys.mirror_count % 2) ? -p.f2 : p.f2;
        p.epd = f2_signed / sys.sys_ap_value;
    } else if (sys.sys_ap_type == SysApType::ObjectNA) {
        const double n0 = sys.surfaces[0].n_post[wl];
        if (!(sys.sys_ap_value > 0.0 && sys.sys_ap_value < n0)) {
            throw std::runtime_error(
                "Object numerical aperture must be smaller than the object-space refractive index.");
        }
        const double u0 = std::asin(sys.sys_ap_value / n0);
        const double z_dist = p.epl_global - sys.surfaces[0].origin.z;
        p.epd = 2.0 * z_dist * std::tan(u0);
    }

    if (!std::isfinite(p.epd) || p.epd <= 0.0) {
        throw std::runtime_error(
            "The specified aperture produces an invalid entrance pupil. Check the aperture and optical power.");
    }

    if (sys.centered && std::isfinite(p.f2) && std::isfinite(p.F2)) {
        p.has_efl = true;
        p.efl = p.f2;
        p.bfl = p.F2 + sys.surfaces[N - 1].origin.z - sys.surfaces[N - 2].origin.z;
        if (sys.sys_ap_type == SysApType::EPD) {
            p.has_fno = true;
            p.fno = std::abs(p.efl) / sys.sys_ap_value;
        }
    }
    return p;
}

inline double surface_sag(const SeqSurface& s, double x, double y) {
    const double r2 = x * x + y * y;
    double z = 0.0;
    if (std::isfinite(s.radius) && s.radius != 0.0) {
        const double rad = 1.0 - (1.0 + s.conic) * r2 / (s.radius * s.radius);
        if (rad < 0.0) return QNAN;
        z = r2 / (s.radius * (1.0 + std::sqrt(rad)));
    }
    if (s.type == SurfType::EvenAsphere) {
        double p = r2;
        for (int i = 0; i < s.n_coeffs; ++i) {
            z += s.coeffs[i] * p;
            p *= r2;
        }
    } else if (s.type == SurfType::OddAsphere) {
        const double r = std::sqrt(r2);
        double p = r;
        for (int i = 0; i < s.n_coeffs; ++i) {
            z += s.coeffs[i] * p;
            p *= r;
        }
    } else if (s.type == SurfType::Irregular) {
        const double px = x / s.rmax;
        const double py = y / s.rmax;
        const double rho2 = px * px + py * py;
        const double u = py * s.cos_theta - px * s.sin_theta;
        z += s.zs * rho2 * rho2 + s.za * u * u + s.zc * rho2 * u;
    }
    return z;
}

inline void surface_normal(const SeqSurface& s, double x, double y, double& nx, double& ny, double& nz) {
    const double r2 = x * x + y * y;
    double dfdx = 0.0, dfdy = 0.0;
    if (s.type == SurfType::Standard) {
        if (!std::isfinite(s.radius) || s.radius == 0.0) {
            nx = 0.0; ny = 0.0; nz = -1.0;
            return;
        }
        const double rad = 1.0 - (1.0 + s.conic) * r2 / (s.radius * s.radius);
        const double denom = s.radius * std::sqrt(rad);
        dfdx = x / denom;
        dfdy = y / denom;
    } else if (s.type == SurfType::EvenAsphere) {
        if (std::isfinite(s.radius) && s.radius != 0.0) {
            const double rad = 1.0 - (1.0 + s.conic) * r2 / (s.radius * s.radius);
            const double denom = s.radius * std::sqrt(rad);
            dfdx = x / denom;
            dfdy = y / denom;
        }
        double p = 1.0;
        for (int i = 0; i < s.n_coeffs; ++i) {
            const double fac = 2.0 * double(i + 1) * s.coeffs[i] * p;
            dfdx += fac * x;
            dfdy += fac * y;
            p *= r2;
        }
    } else if (s.type == SurfType::OddAsphere) {
        if (std::isfinite(s.radius) && s.radius != 0.0) {
            const double rad = 1.0 - (1.0 + s.conic) * r2 / (s.radius * s.radius);
            const double denom = s.radius * std::sqrt(rad);
            dfdx = x / denom;
            dfdy = y / denom;
        }
        const double r = std::sqrt(r2);
        for (int i = 0; i < s.n_coeffs; ++i) {
            const double rp = (i == 0) ? (1.0 / r) : (i == 1 ? 1.0 : std::pow(r, i - 1));
            const double xt = double(i + 1) * x * s.coeffs[i] * rp;
            const double yt = double(i + 1) * y * s.coeffs[i] * rp;
            if (std::isfinite(xt)) dfdx += xt;
            if (std::isfinite(yt)) dfdy += yt;
        }
    } else if (s.type == SurfType::Irregular) {
        const double cv = (!std::isfinite(s.radius) || s.radius == 0.0) ? 0.0 : (1.0 / s.radius);
        const double q = std::sqrt(std::max(1.0 - (1.0 + s.conic) * cv * cv * r2, 1e-14));
        const double px = x / s.rmax;
        const double py = y / s.rmax;
        const double rho2 = px * px + py * py;
        const double u = py * s.cos_theta - px * s.sin_theta;
        dfdx = cv * x / q + (4.0 * s.zs * rho2 * px - 2.0 * s.za * u * s.sin_theta + s.zc * (2.0 * px * u - rho2 * s.sin_theta)) / s.rmax;
        dfdy = cv * y / q + (4.0 * s.zs * rho2 * py + 2.0 * s.za * u * s.cos_theta + s.zc * (2.0 * py * u + rho2 * s.cos_theta)) / s.rmax;
    }
    const double mag = std::sqrt(dfdx * dfdx + dfdy * dfdy + 1.0);
    nx = dfdx / mag;
    ny = dfdy / mag;
    nz = -1.0 / mag;
}

inline double standard_distance(const SeqSurface& s, double x, double y, double z, double L, double M, double N) {
    if (!std::isfinite(s.radius) || s.radius == 0.0) {
        const double N_safe = std::abs(N) > 1e-14 ? N : 1e-14;
        return -z / N_safe;
    }
    const double a = s.conic * N * N + L * L + M * M + N * N;
    const double b = 2.0 * s.conic * N * z + 2.0 * L * x + 2.0 * M * y - 2.0 * N * s.radius + 2.0 * N * z;
    const double c = s.conic * z * z - 2.0 * s.radius * z + x * x + y * y + z * z;
    const double d = b * b - 4.0 * a * c;
    if (d < 0.0) return QNAN;
    const double sign_b = (b >= 0.0) ? 1.0 : -1.0;
    const double q = -0.5 * (b + sign_b * std::sqrt(d));
    const double t1 = q / a;
    const double t2 = c / q;
    const double z1 = z + t1 * N;
    const double z2 = z + t2 * N;
    const bool geom_is_1 = std::abs(z1) <= std::abs(z2);
    const double t_geom = geom_is_1 ? t1 : t2;
    if (std::abs(N) > 1e-2) return t_geom;

    auto entry_dot = [&](double tx) {
        const double xt = x + tx * L, yt = y + tx * M;
        const double r2 = xt * xt + yt * yt;
        const double rad = 1.0 - (1.0 + s.conic) * r2 / (s.radius * s.radius);
        const double denom = s.radius * std::sqrt(rad);
        return L * xt / denom + M * yt / denom - N;
    };
    const double sign_n = (N < 0.0) ? -1.0 : 1.0;
    const bool entry1 = entry_dot(t1) * sign_n < 0.0;
    const bool entry2 = entry_dot(t2) * sign_n < 0.0;
    const bool geom_valid = geom_is_1 ? entry1 : entry2;
    const bool other_valid = geom_is_1 ? entry2 : entry1;
    return (!geom_valid && other_valid) ? (geom_is_1 ? t2 : t1) : t_geom;
}

inline double surface_distance(const SeqSurface& s, double x, double y, double z, double L, double M, double N) {
    double t = standard_distance(s, x, y, z, L, M, N);
    if (s.type == SurfType::Standard) return t;
    if (!std::isfinite(t)) return t;
    for (int iter = 0; iter < s.max_iter; ++iter) {
        const double xi = x + t * L;
        const double yi = y + t * M;
        const double zi = z + t * N;
        const double f_t = surface_sag(s, xi, yi) - zi;
        if (!std::isfinite(f_t)) return QNAN;
        if (std::abs(f_t) < s.tol) break;
        double nx, ny, nz;
        surface_normal(s, xi, yi, nx, ny, nz);
        const double nz_safe = std::abs(nz) > 1e-14 ? nz : 1e-14;
        const double fx = -nx / nz_safe;
        const double fy = -ny / nz_safe;
        const double df_dt = fx * L + fy * M - N;
        const double df_safe = std::abs(df_dt) > 1e-14 ? df_dt : 1e-14;
        t -= f_t / df_safe;
        if (!std::isfinite(t)) return QNAN;
    }
    return t;
}

inline bool is_clipped(const SeqSurface& s, double x, double y) {
    switch (s.ap_type) {
        case ApType::None: return false;
        case ApType::Circular: {
            const double r2 = x * x + y * y;
            return (r2 > s.ap_p1 * s.ap_p1) || (s.ap_p0 > 0.0 && r2 < s.ap_p0 * s.ap_p0);
        }
        case ApType::Rectangular:
            return std::abs(x) > s.ap_p0 || std::abs(y) > s.ap_p1;
        case ApType::Elliptical: {
            const double ux = x / s.ap_p0, uy = y / s.ap_p1;
            return (ux * ux + uy * uy) > 1.0;
        }
    }
    return false;
}

struct TraceRaysOut {
    std::vector<double> img_x, img_y; // local image coordinates
    std::vector<uint8_t> valid;
    // Optional per-surface world xyz for display paths: [surf * nrays + ray]
    std::vector<Vec3> path_xyz;
    std::vector<uint8_t> path_alive;
};

// Trace a batch of rays for one field & wavelength, checking all Optiland/bridge.py validations.
inline void trace_batch(
    const SeqSystem& sys, const ParaxialData& parax,
    double hx, double hy, int wl_idx,
    const double* px, const double* py, int n_rays,
    bool record_paths, TraceRaysOut& out,
    const std::atomic<bool>* cancel = nullptr) {
    const int N = int(sys.surfaces.size());
    out.img_x.resize(n_rays);
    out.img_y.resize(n_rays);
    out.valid.resize(n_rays);
    if (record_paths) {
        out.path_xyz.resize(size_t(N) * n_rays);
        out.path_alive.resize(size_t(N) * n_rays);
    }

    const bool obj_inf = !std::isfinite(sys.surfaces[0].thickness);
    const double fx = sys.max_field * hx;
    const double fy = sys.max_field * hy;
    const double epd_half = parax.epd * 0.5;
    const double epl_global = parax.epl_global;

    double base_x = 0.0, base_y = 0.0, base_z = 0.0;
    if (obj_inf) {
        double min_z = 0.0;
        const double z1 = sys.surfaces[1].origin.z;
        for (int k = 1; k < N - 1; ++k) {
            min_z = std::min(min_z, sys.surfaces[k].origin.z - z1);
        }
        const double offset = parax.epd - min_z;
        const double d = offset + parax.epl;
        const double theta_tot = std::hypot(fx, fy);
        const double sgn = (std::cos(theta_tot * (PI / 180.0)) < 0.0) ? -1.0 : 1.0;
        base_x = -sgn * std::tan(fx * (PI / 180.0)) * d;
        base_y = -sgn * std::tan(fy * (PI / 180.0)) * d;
        base_z = epl_global - sgn * d;
    } else if (sys.field_type == 0) {
        const double dist_ep = epl_global - sys.surfaces[0].origin.z;
        base_x = -std::tan(fx * (PI / 180.0)) * dist_ep;
        base_y = -std::tan(fy * (PI / 180.0)) * dist_ep;
        base_z = sys.surfaces[0].origin.z;
    } else {
        base_x = fx;
        base_y = fy;
        base_z = sys.surfaces[0].origin.z;
    }

    const auto& img_surf = sys.surfaces[N - 1];

    for (int j = 0; j < n_rays; ++j) {
        if (cancel && (j & 255) == 0 && cancel->load(std::memory_order_relaxed)) {
            throw std::runtime_error("CANCELLED");
        }
        const double x1 = px[j] * epd_half;
        const double y1 = py[j] * epd_half;
        double wx = obj_inf ? (x1 + base_x) : base_x;
        double wy = obj_inf ? (y1 + base_y) : base_y;
        double wz = base_z;
        const double dx = x1 - wx;
        const double dy = y1 - wy;
        const double dz = epl_global - wz;
        const double mag = std::sqrt(dx * dx + dy * dy + dz * dz);
        double wL, wM, wN;
        if (mag < 1e-9) {
            wL = 0.0; wM = 0.0; wN = 1.0;
        } else {
            wL = dx / mag; wM = dy / mag; wN = dz / mag;
        }
        double intensity = 1.0;
        if (record_paths) {
            out.path_xyz[j] = {wx, wy, wz};
            out.path_alive[j] = 1;
        }

        for (int k = 1; k < N; ++k) {
            const auto& surf = sys.surfaces[k];
            const double prev_wx = wx, prev_wy = wy, prev_wz = wz;
            const double prev_wL = wL, prev_wM = wM, prev_wN = wN;
            const double prev_int = intensity;

            // Localize
            double lx, ly, lz, lL, lM, lN;
            if (surf.identity_R) {
                lx = wx - surf.origin.x;
                ly = wy - surf.origin.y;
                lz = wz - surf.origin.z;
                lL = wL; lM = wM; lN = wN;
            } else {
                const Vec3 lp = mat_t_mul_vec(surf.R, {wx - surf.origin.x, wy - surf.origin.y, wz - surf.origin.z});
                const Vec3 ld = mat_t_mul_vec(surf.R, {wL, wM, wN});
                lx = lp.x; ly = lp.y; lz = lp.z;
                lL = ld.x; lM = ld.y; lN = ld.z;
            }

            // Intersect & propagate
            const double t = surface_distance(surf, lx, ly, lz, lL, lM, lN);
            lx += t * lL;
            ly += t * lM;
            lz += t * lN;

            // World hit point for check_intersections & path recording
            if (surf.identity_R) {
                wx = lx + surf.origin.x;
                wy = ly + surf.origin.y;
                wz = lz + surf.origin.z;
            } else {
                const Vec3 wp = mat_mul_vec(surf.R, {lx, ly, lz});
                wx = wp.x + surf.origin.x;
                wy = wp.y + surf.origin.y;
                wz = wp.z + surf.origin.z;
            }

            // Exact bridge.py::check_intersections check!
            if (prev_int > 0.0 &&
                std::isfinite(wx) && std::isfinite(wy) && std::isfinite(wz) &&
                std::isfinite(prev_wL) && std::isfinite(prev_wM) && std::isfinite(prev_wN)) {
                const double t_world = (wx - prev_wx) * prev_wL + (wy - prev_wy) * prev_wM + (wz - prev_wz) * prev_wN;
                if (t_world < -1e-8) {
                    throw std::runtime_error(
                        "Surface " + std::to_string(k) +
                        ": backward/virtual propagation detected. Check overlapping geometry and signed distances.");
                }
                const double sag = surface_sag(surf, lx, ly);
                const double residual = std::abs(lz - sag);
                const double tol = 1e-8 + 1e-11 * std::max(1.0, std::abs(lz));
                if (!std::isfinite(residual) || residual > tol) {
                    throw std::runtime_error(
                        "Surface " + std::to_string(k) +
                        ": intersection did not satisfy the surface sag equation. No optical result was accepted.");
                }
            }

            // Clip physical aperture
            if (is_clipped(surf, lx, ly)) intensity = 0.0;

            // Interact (all non-image surfaces)
            if (k < N - 1) {
                double nx, ny, nz;
                surface_normal(surf, lx, ly, nx, ny, nz);
                double dot_v = lL * nx + lM * ny + lN * nz;
                const double sgn = (dot_v > 0.0) ? 1.0 : ((dot_v < 0.0) ? -1.0 : 0.0);
                nx *= sgn; ny *= sgn; nz *= sgn;
                dot_v = std::abs(dot_v);
                if (surf.is_mirror) {
                    lL -= 2.0 * dot_v * nx;
                    lM -= 2.0 * dot_v * ny;
                    lN -= 2.0 * dot_v * nz;
                } else {
                    const double n1 = sys.surfaces[k - 1].n_post[wl_idx];
                    const double n2 = surf.n_post[wl_idx];
                    const double u = n1 / n2;
                    const double rad = 1.0 - u * u * (1.0 - dot_v * dot_v);
                    if (rad < 0.0) {
                        lL = QNAN; lM = QNAN; lN = QNAN;
                    } else {
                        const double root = std::sqrt(rad);
                        lL = u * lL + nx * root - u * nx * dot_v;
                        lM = u * lM + ny * root - u * ny * dot_v;
                        lN = u * lN + nz * root - u * nz * dot_v;
                    }
                }
            }

            // Globalize direction
            if (surf.identity_R) {
                wL = lL; wM = lM; wN = lN;
            } else {
                const Vec3 wd = mat_mul_vec(surf.R, {lL, lM, lN});
                wL = wd.x; wM = wd.y; wN = wd.z;
            }

            if (record_paths) {
                out.path_xyz[size_t(k) * n_rays + j] = {wx, wy, wz};
                out.path_alive[size_t(k) * n_rays + j] = (intensity > 0.0) ? 1 : 0;
            }

            if (k == N - 1) {
                out.img_x[j] = lx;
                out.img_y[j] = ly;
                out.valid[j] = (intensity > 0.0 &&
                                std::isfinite(wx) && std::isfinite(wy) && std::isfinite(wz) &&
                                std::isfinite(wL) && std::isfinite(wM) && std::isfinite(wN)) ? 1 : 0;
            }
        }
    }
}

struct SpotStats {
    double rms = 0.0;
    double geometric_radius = 0.0;
    double cx = 0.0, cy = 0.0;
    int launched = 0, lost = 0;
    double encircled80 = 0.0;
    std::vector<double> sorted_radii;
    std::vector<double> cum_weights;
    std::vector<double> residuals;
    std::vector<int> lost_rays;
};

struct SpotWaveRow {
    double wavelength = 0.0;
    double weight = 0.0;
    int launched = 0;
    int lost = 0;
    bool has_transmission = false;
    double pupil_transmission = 0.0;
    std::vector<double> pts_x, pts_y; // surviving points (for full trace)
};

struct FieldMeritOut {
    int field = 0;
    SpotStats stats;
    std::vector<SpotWaveRow> spots;
};

struct MeritOutput {
    std::vector<FieldMeritOut> fields;
    ParaxialData parax;
    double elapsed_ms = 0.0;
};

struct FanRow {
    double wavelength = 0.0;
    bool is_y = false;
    std::vector<double> pupil;
    std::vector<double> values;
};

struct PathRow {
    double wavelength = 0.0;
    std::vector<Vec3> points; // length N, NaN for terminated
};

struct SurfaceShapeRow {
    int surface = 0;
    std::string material;
    bool stop = false;
    Vec3 vertex{};
    std::vector<Vec3> points; // length 100
};

struct FullTraceOutput {
    int field = 0;
    int rings = 8;
    SpotStats stats;
    ParaxialData parax;
    std::vector<SpotWaveRow> spots;
    std::vector<PathRow> paths;
    std::vector<SurfaceShapeRow> surfaces;
    std::vector<FanRow> fans;
    double elapsed_ms = 0.0;
};

inline void validation_rays(std::vector<double>& vx, std::vector<double>& vy) {
    // Exact copy of seq_merit.py: 11 layout + 1 chief + 65 x-fan + 65 y-fan = 142 rays.
    vx.clear();
    vy.clear();
    vx.reserve(142);
    vy.reserve(142);
    const double s10 = 2.0 / 10.0;
    for (int i = 0; i < 11; ++i) { vx.push_back(0.0); vy.push_back(i == 10 ? 1.0 : (-1.0 + double(i) * s10)); }
    vx.push_back(0.0); vy.push_back(0.0);
    const double s64 = 2.0 / 64.0;
    for (int i = 0; i < 65; ++i) { vx.push_back(i == 64 ? 1.0 : (-1.0 + double(i) * s64)); vy.push_back(0.0); }
    for (int i = 0; i < 65; ++i) { vx.push_back(0.0); vy.push_back(i == 64 ? 1.0 : (-1.0 + double(i) * s64)); }
}

inline SpotStats compute_spot_stats(
    const std::vector<SpotWaveRow>& rows,
    const std::vector<std::vector<uint8_t>>& masks,
    const std::vector<double>* gauss_q,
    bool want_residuals,
    bool keep_curves) {
    size_t total_surv = 0;
    size_t total_launched = 0;
    for (const auto& r : rows) {
        total_surv += r.pts_x.size();
        total_launched += size_t(r.launched);
    }
    if (total_surv == 0) {
        throw std::runtime_error(
            "No rays reached the image. Check geometry, stop, apertures, material and image position.");
    }
    std::vector<double> px, py, weights;
    px.reserve(total_surv);
    py.reserve(total_surv);
    weights.reserve(total_surv);
    int launched = 0, lost = 0;
    for (size_t wi = 0; wi < rows.size(); ++wi) {
        const auto& r = rows[wi];
        launched += r.launched;
        lost += r.lost;
        if (gauss_q == nullptr) {
            const double w = r.weight / double(r.launched);
            for (size_t j = 0; j < r.pts_x.size(); ++j) {
                px.push_back(r.pts_x[j]);
                py.push_back(r.pts_y[j]);
                weights.push_back(w);
            }
        } else {
            const auto& m = masks[wi];
            size_t pk = 0;
            for (size_t j = 0; j < m.size(); ++j) {
                if (m[j]) {
                    const double w = r.weight * (*gauss_q)[j];
                    px.push_back(r.pts_x[pk]);
                    py.push_back(r.pts_y[pk]);
                    weights.push_back(w);
                    pk++;
                }
            }
        }
    }
    const double w_sum = np_pairwise_sum(weights.data(), total_surv);
    double cx = 0.0, cy = 0.0;
    for (size_t i = 0; i < total_surv; ++i) {
        weights[i] /= w_sum;
        cx += px[i] * weights[i];
        cy += py[i] * weights[i];
    }
    std::vector<double> rad(total_surv), wr2(total_surv);
    double geo = 0.0;
    for (size_t i = 0; i < total_surv; ++i) {
        const double dx = px[i] - cx;
        const double dy = py[i] - cy;
        const double r = std::sqrt(dx * dx + dy * dy);
        rad[i] = r;
        wr2[i] = weights[i] * (r * r);
        if (r > geo) geo = r;
    }
    const double sum_w_r2 = np_pairwise_sum(wr2.data(), total_surv);
    std::vector<size_t> order(total_surv);
    std::iota(order.begin(), order.end(), 0);
    std::stable_sort(order.begin(), order.end(), [&](size_t a, size_t b) { return rad[a] < rad[b]; });
    std::vector<double> sorted_r(total_surv), cum(total_surv);
    double c_acc = 0.0;
    for (size_t i = 0; i < total_surv; ++i) {
        sorted_r[i] = rad[order[i]];
        c_acc += weights[order[i]];
        cum[i] = c_acc;
    }
    auto it = std::lower_bound(cum.begin(), cum.end(), 0.8);
    size_t idx80 = (it == cum.end()) ? (total_surv - 1) : size_t(it - cum.begin());

    SpotStats st;
    st.rms = std::sqrt(sum_w_r2);
    st.geometric_radius = geo;
    st.cx = cx;
    st.cy = cy;
    st.launched = launched;
    st.lost = lost;
    st.encircled80 = sorted_r[idx80];
    if (keep_curves) {
        st.sorted_radii = std::move(sorted_r);
        st.cum_weights = std::move(cum);
    }
    if (want_residuals) {
        st.residuals.assign(total_launched * 2, 0.0);
        size_t global_ray = 0;
        size_t surv_idx = 0;
        for (size_t wi = 0; wi < masks.size(); ++wi) {
            const auto& m = masks[wi];
            for (size_t j = 0; j < m.size(); ++j) {
                if (m[j]) {
                    const double sw = std::sqrt(weights[surv_idx]);
                    st.residuals[2 * global_ray] = (px[surv_idx] - cx) * sw;
                    st.residuals[2 * global_ray + 1] = (py[surv_idx] - cy) * sw;
                    surv_idx++;
                } else {
                    st.lost_rays.push_back(int(global_ray));
                }
                global_ray++;
            }
        }
    }
    return st;
}

inline MeritOutput run_seq_merit(
    const SeqSystem& sys,
    const std::vector<int>& field_indices,
    int rings,
    bool gaussian,
    int arms,
    bool residuals,
    const std::atomic<bool>* cancel = nullptr) {
    const auto t0 = std::chrono::steady_clock::now();
    const ParaxialData parax = compute_paraxial(sys);

    std::vector<double> ppx, ppy, pq;
    if (gaussian) make_gaussian_pupil(rings, arms, ppx, ppy, pq);
    else make_hexapolar_pupil(rings, ppx, ppy);
    const int n_pupil = int(ppx.size());

    std::vector<double> vx, vy;
    validation_rays(vx, vy);
    std::vector<double> all_px(ppx);
    std::vector<double> all_py(ppy);
    all_px.insert(all_px.end(), vx.begin(), vx.end());
    all_py.insert(all_py.end(), vy.begin(), vy.end());
    const int n_all = int(all_px.size());

    MeritOutput out;
    out.parax = parax;
    out.fields.reserve(field_indices.size());
    TraceRaysOut traced;

    for (int fi : field_indices) {
        const auto& f = sys.fields[fi];
        const double hx = f.x / sys.max_field;
        const double hy = f.y / sys.max_field;
        std::vector<SpotWaveRow> rows;
        std::vector<std::vector<uint8_t>> masks;
        for (int wi = 0; wi < int(sys.wavelengths.size()); ++wi) {
            const auto& w = sys.wavelengths[wi];
            if (w.weight <= 0.0) continue;
            trace_batch(sys, parax, hx, hy, wi, all_px.data(), all_py.data(), n_all, false, traced, cancel);
            SpotWaveRow row;
            row.wavelength = w.value;
            row.weight = w.weight;
            row.launched = n_pupil;
            row.lost = 0;
            row.has_transmission = gaussian;
            row.pupil_transmission = 0.0;
            std::vector<uint8_t> mask(n_pupil);
            row.pts_x.reserve(n_pupil);
            row.pts_y.reserve(n_pupil);
            for (int j = 0; j < n_pupil; ++j) {
                mask[j] = traced.valid[j];
                if (mask[j]) {
                    row.pts_x.push_back(traced.img_x[j]);
                    row.pts_y.push_back(traced.img_y[j]);
                    if (gaussian) row.pupil_transmission += pq[j];
                } else {
                    row.lost++;
                }
            }
            rows.push_back(std::move(row));
            masks.push_back(std::move(mask));
        }
        FieldMeritOut fm;
        fm.field = fi;
        fm.stats = compute_spot_stats(rows, masks, gaussian ? &pq : nullptr, residuals, false);
        fm.spots = std::move(rows);
        out.fields.push_back(std::move(fm));
    }
    out.elapsed_ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
    return out;
}

inline FullTraceOutput run_seq_trace_full(
    const SeqSystem& sys, int field_index, int rings,
    const std::atomic<bool>* cancel = nullptr) {
    const auto t0 = std::chrono::steady_clock::now();
    const ParaxialData parax = compute_paraxial(sys);

    std::vector<double> ppx, ppy;
    make_hexapolar_pupil(rings, ppx, ppy);
    const int n_pupil = int(ppx.size());

    std::vector<double> lay_px(11, 0.0), lay_py(11);
    const double s10 = 2.0 / 10.0;
    for (int i = 0; i < 11; ++i) lay_py[i] = (i == 10) ? 1.0 : (-1.0 + double(i) * s10);
    std::vector<double> fan_p(65), fan_z(65, 0.0);
    const double s64 = 2.0 / 64.0;
    for (int i = 0; i < 65; ++i) fan_p[i] = (i == 64) ? 1.0 : (-1.0 + double(i) * s64);
    const double chief_p = 0.0;

    const auto& f = sys.fields[field_index];
    const double hx = f.x / sys.max_field;
    const double hy = f.y / sys.max_field;
    const int N = int(sys.surfaces.size());

    FullTraceOutput out;
    out.field = field_index;
    out.rings = rings;
    out.parax = parax;

    std::vector<std::vector<uint8_t>> masks;
    TraceRaysOut traced;

    for (int wi = 0; wi < int(sys.wavelengths.size()); ++wi) {
        const auto& w = sys.wavelengths[wi];
        if (w.weight <= 0.0) continue;

        // 1. Pupil rays
        trace_batch(sys, parax, hx, hy, wi, ppx.data(), ppy.data(), n_pupil, false, traced, cancel);
        SpotWaveRow row;
        row.wavelength = w.value;
        row.weight = w.weight;
        row.launched = n_pupil;
        row.lost = 0;
        std::vector<uint8_t> mask(n_pupil);
        row.pts_x.reserve(n_pupil);
        row.pts_y.reserve(n_pupil);
        for (int j = 0; j < n_pupil; ++j) {
            mask[j] = traced.valid[j];
            if (mask[j]) {
                row.pts_x.push_back(traced.img_x[j]);
                row.pts_y.push_back(traced.img_y[j]);
            } else {
                row.lost++;
            }
        }
        out.spots.push_back(std::move(row));
        masks.push_back(std::move(mask));

        // 2. Layout paths (11 rays)
        trace_batch(sys, parax, hx, hy, wi, lay_px.data(), lay_py.data(), 11, true, traced, cancel);
        for (int j = 0; j < 11; ++j) {
            PathRow pr;
            pr.wavelength = w.value;
            pr.points.resize(N);
            bool terminated = false;
            for (int k = 0; k < N; ++k) {
                const Vec3 pt = traced.path_xyz[size_t(k) * 11 + j];
                const bool alive = traced.path_alive[size_t(k) * 11 + j] != 0;
                if (terminated) {
                    pr.points[k] = {QNAN, QNAN, QNAN};
                } else {
                    pr.points[k] = pt;
                    if (!alive || !std::isfinite(pt.x) || !std::isfinite(pt.y) || !std::isfinite(pt.z)) {
                        terminated = true;
                    }
                }
            }
            out.paths.push_back(std::move(pr));
        }

        // 3. Chief + X/Y fans
        trace_batch(sys, parax, hx, hy, wi, &chief_p, &chief_p, 1, false, traced, cancel);
        const double ch_x = traced.img_x[0], ch_y = traced.img_y[0];

        // X fan
        trace_batch(sys, parax, hx, hy, wi, fan_p.data(), fan_z.data(), 65, false, traced, cancel);
        {
            FanRow fx_row;
            fx_row.wavelength = w.value;
            fx_row.is_y = false;
            fx_row.pupil = fan_p;
            fx_row.values.resize(65);
            for (int i = 0; i < 65; ++i) {
                fx_row.values[i] = traced.valid[i] ? (traced.img_x[i] - ch_x) : QNAN;
            }
            out.fans.push_back(std::move(fx_row));
        }
        // Y fan
        trace_batch(sys, parax, hx, hy, wi, fan_z.data(), fan_p.data(), 65, false, traced, cancel);
        {
            FanRow fy_row;
            fy_row.wavelength = w.value;
            fy_row.is_y = true;
            fy_row.pupil = fan_p;
            fy_row.values.resize(65);
            for (int i = 0; i < 65; ++i) {
                fy_row.values[i] = traced.valid[i] ? (traced.img_y[i] - ch_y) : QNAN;
            }
            out.fans.push_back(std::move(fy_row));
        }
    }

    out.stats = compute_spot_stats(out.spots, masks, nullptr, false, true);

    // Surface profiles (100 points per non-object surface)
    out.surfaces.reserve(N - 1);
    for (int k = 1; k < N; ++k) {
        const auto& s = sys.surfaces[k];
        SurfaceShapeRow sr;
        sr.surface = s.original_index;
        sr.material = s.material_name;
        sr.stop = s.is_stop;
        sr.vertex = s.origin;
        double semi = s.semi_diameter;
        if (semi <= 0.0) semi = std::max(sys.sys_ap_value * 0.5, 1.0);
        sr.points.resize(100);
        for (int i = 0; i < 100; ++i) {
            const double y = -semi + (2.0 * semi * double(i)) / 99.0;
            const double z = surface_sag(s, 0.0, y);
            if (s.identity_R) {
                sr.points[i] = {s.origin.x, y + s.origin.y, z + s.origin.z};
            } else {
                const Vec3 wp = mat_mul_vec(s.R, {0.0, y, z});
                sr.points[i] = {wp.x + s.origin.x, wp.y + s.origin.y, wp.z + s.origin.z};
            }
        }
        out.surfaces.push_back(std::move(sr));
    }

    out.elapsed_ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - t0).count();
    return out;
}

} // namespace optical_seq
