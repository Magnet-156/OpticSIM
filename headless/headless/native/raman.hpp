#pragma once
#include "nsc_fast.hpp"
#include "raman_glass.hpp"
#include <array>
#include <cmath>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <numeric>
#include <vector>

#ifndef OWB_RAMAN_NEON
#if defined(__aarch64__) || defined(_M_ARM64)
#define OWB_RAMAN_NEON 1
#else
#define OWB_RAMAN_NEON 0
#endif
#endif
#if OWB_RAMAN_NEON
#include <arm_neon.h>
#endif


// High-performance incoherent first-order Stokes transport.
// All distances in mm. The probe is the audited native scene. The sample is a
// stack of aligned homogeneous slabs with Fresnel front/back faces and black,
// finite lateral edges.
namespace optical_fast::raman {

using Grid = std::vector<double>;
using FGrid = std::vector<float>;
constexpr int batches = 16;
constexpr int step_limit = 100000;
using Clock = std::chrono::steady_clock;

// ============================================================================
// Typed output structures (direct N-API conversion, zero JSON serialization)
// ============================================================================
struct PathOut {
    const char *type = "";
    double wavelength = 0;
    std::vector<double> xyz;
};

struct FiberBudget {
    uint64_t hits = 0;
    double front = 0, accepted = 0, reflected = 0, outside = 0;
    void record(const optical_fiber::EntrancePower &p) {
        if (p.front_incident > 0) {
            hits++;
            front += p.front_incident;
            accepted += p.accepted;
            reflected += p.facet_reflection;
            outside += p.outside_na_transmission;
        }
    }
    void add(const FiberBudget &b) {
        hits += b.hits;
        front += b.front;
        accepted += b.accepted;
        reflected += b.reflected;
        outside += b.outside;
    }
};

struct IncidenceSummary {
    bool present = false;
    double bypass = 0, viaOptic = 0;
    bool hasP95 = false, hasP99 = false, hasMean = false;
    double p95Deg = 0, p99Deg = 0, meanDeg = 0;
};

struct Incidence {
    std::array<double, 1801> weights{};
    double bypass = 0, power = 0, moment = 0;
    void record(double cosine, double accepted) {
        if (accepted <= 0)
            return;
        if (cosine < 0) {
            bypass += accepted;
            return;
        }
        const double degrees = std::acos(std::min(1., cosine)) * (180.0 / physics::PI);
        const long idx = std::clamp(std::lround(20.0 * degrees), 0L, 1800L);
        weights[size_t(idx)] += accepted;
        moment += degrees * accepted;
        power += accepted;
    }
    void add(const Incidence &v) {
        moment += v.moment;
        power += v.power;
        bypass += v.bypass;
        for (size_t i = 0; i < weights.size(); i++)
            weights[i] += v.weights[i];
    }
    IncidenceSummary summarize() const {
        IncidenceSummary out;
        out.present = true;
        out.bypass = bypass;
        out.viaOptic = power;
        auto quantile = [&](double f, bool &has, double &val) {
            double sum = 0;
            for (size_t i = 0; power > 0 && i < weights.size(); i++) {
                sum += weights[i];
                if (sum >= power * f) {
                    has = true;
                    val = i / 20.0;
                    return;
                }
            }
            has = false;
        };
        quantile(.95, out.hasP95, out.p95Deg);
        quantile(.99, out.hasP99, out.p99Deg);
        if (power > 0) {
            out.hasMean = true;
            out.meanDeg = moment / power;
        }
        return out;
    }
};

struct GlassBandOut {
    double generatedPerCoefficient = 0;
    double detectedPerCoefficient = 0;
    bool hasSE = false;
    double standardErrorPerCoefficient = 0;
    bool hasEffSE = false;
    double efficiencyStandardError = 0;
};

struct GlassOpticOut {
    int object = 0;
    double pumpTrackWmm = 0;
    std::vector<GlassBandOut> bands;
};

struct GlassOut {
    bool present = false;
    int nx = 0, nz = 0;
    std::vector<GlassOpticOut> optics;
};

struct OmissionOut {
    double elasticPower = 0;
    double detected = 0;
    std::vector<double> peaks;
};

struct FiberOut {
    bool present = false;
    FiberBudget total;
    bool hasCouplingSE = false;
    double couplingStandardError = 0;
    std::vector<FiberBudget> peaks;
};

struct SolverOutput {
    bool present = false;
    std::vector<double> generated, detected, depth, standardErrors;
    std::vector<bool> hasEfficiencyError;
    std::vector<double> efficiencyErrors;
    double target = 0, elasticPower = 0, elasticStandardError = 0, targetStandardError = 0;
    uint64_t tissueSteps = 0, pumpSplits = 0, edgeLosses = 0, entries = 0, histories = 0;
    uint64_t internalRoulette = 0, truncated = 0;
    bool hasAcceptedPackets = false;
    uint64_t acceptedPackets = 0;
    IncidenceSummary laserIncidence, stokesIncidence;
    bool hasOmissions = false;
    std::vector<OmissionOut> omissions;
    GlassOut glass;
    FiberOut fiber;
    bool hasPaths = false;
    std::vector<PathOut> paths;
    bool hasMaps = false, hasCollectionMap = false;
    std::vector<double> mapExcitation, mapOrigin, mapCollection;
    double ms = 0;
};

struct FiberCoreOut {
    int object = 0;
    double diameterUm = 0, na = 0, coreIndex = 0;
};

struct RamanOutput {
    size_t threads = 1;
    int batchesCount = batches;
    bool guidedLaunch = false;
    double inputPower = 0;
    std::vector<double> xEdges, zEdges;
    std::vector<int> layerAt;
    std::vector<FiberCoreOut> fiberCores;
    SolverOutput adjoint, forward;
    double physicalMs = 0;
};

// ============================================================================
// Persistent scratch storage & caches owned by FastNscEngine
// ============================================================================
struct RamanScratch {
    std::vector<Grid> block_pump;
    std::vector<Grid> block_rev;
    std::vector<FGrid> block_fpump;
    std::vector<FGrid> block_frev;
    std::vector<Grid> block_gpump;
    std::vector<Grid> block_grev;
    std::deque<Grid> sub_grids;
    std::deque<FGrid> sub_fgrids;
    std::deque<Grid> sub_ggrids;
    Grid merged_pump;
    Grid merged_rev;
    Grid merged_gpump;
    Grid merged_grev;

    uint64_t glass_gen = UINT64_MAX;
    int glass_grid_nx = -1;
    std::vector<int> glass_ids;
    GlassGrid cached_glass;

    // Multi-band reverse grid pools (up to 4 concurrent reverse bands, S=1 per band!)
    static constexpr int max_band_slots = 4;
    std::array<std::vector<Grid>, max_band_slots> multi_br;
    std::array<std::vector<FGrid>, max_band_slots> multi_bfr;
    std::array<std::vector<Grid>, max_band_slots> multi_bgr;

    void clear_scene_caches() {
        glass_gen = UINT64_MAX;
        glass_grid_nx = -1;
        glass_ids.clear();
    }
};

// ============================================================================
// Fast Counter-Based PRNG (Weyl + lowbias32) & zero-div NEON math helpers
// ============================================================================
struct Xoshiro128 {
    uint32_t s[2]; // s[0] = counter, s[1] = unique odd Weyl increment
    static Xoshiro128 from_seed(uint64_t seed) {
        const uint64_t a = physics::splitmix64(seed);
        const uint64_t b = physics::splitmix64(a);
        return {{uint32_t(a), uint32_t(b) | 1u}};
    }
    static inline uint32_t mix32(uint32_t x) {
        x ^= x >> 16;
        x *= 0x7feb352du;
        x ^= x >> 15;
        x *= 0x846ca68bu;
        x ^= x >> 16;
        return x;
    }
    inline uint32_t next_u32() {
        s[0] += s[1];
        return mix32(s[0]);
    }
    inline float draw_f() {
        const uint32_t bits = (next_u32() >> 9) | 0x3f800000u;
        float f;
        std::memcpy(&f, &bits, sizeof(f));
        return f - 0.99999994f;
    }
    inline double draw() {
        const uint64_t hi = uint64_t(next_u32()) << 20;
        const uint64_t lo = uint64_t(next_u32() >> 12);
        return (double(hi | lo) + 0.5) * 0x1p-52;
    }
    inline Vec3 sphere() {
        double c = 2.0 * draw() - 1.0;
        double s_val = std::sqrt(std::max(0.0, 1.0 - c * c));
        double phi = 2.0 * physics::PI * draw();
        double sp, cp;
#ifdef __APPLE__
        __sincos(phi, &sp, &cp);
#else
        sp = std::sin(phi);
        cp = std::cos(phi);
#endif
        return {s_val * cp, s_val * sp, c};
    }
    inline Vec3 scatter(Vec3 d, double g, double one_minus_g2, double) {
        if (g < 1e-8)
            return sphere();
        const double u = draw();
        const double om_g = 1.0 - g;
        const double denom = om_g + (2.0 * g) * u;
        const double inv_denom = 1.0 / denom;
        const double a = one_minus_g2 * inv_denom;
        const double om_c = std::clamp((om_g * (1.0 - u) * inv_denom) * (a + om_g), 0.0, 2.0);
        const double c = 1.0 - om_c;
        const double s_val = std::sqrt(std::max(0.0, om_c * (2.0 - om_c)));
        double sp, cp;
#ifdef __APPLE__
        __sincos(2.0 * physics::PI * draw(), &sp, &cp);
#else
        double phi = 2.0 * physics::PI * draw();
        sp = std::sin(phi);
        cp = std::cos(phi);
#endif
        const double sign = std::copysign(1.0, d.z);
        const double da = -1.0 / (sign + d.z);
        const double db = d.x * d.y * da;
        const Vec3 uvec{1.0 + sign * d.x * d.x * da, sign * db, -sign * d.x};
        const Vec3 vvec{db, sign + d.y * d.y * da, -d.y};
        return {d.x * c + uvec.x * (s_val * cp) + vvec.x * (s_val * sp),
                d.y * c + uvec.y * (s_val * cp) + vvec.y * (s_val * sp),
                d.z * c + uvec.z * (s_val * cp) + vvec.z * (s_val * sp)};
    }
};

// Fast float32 phi1(-x) = (1 - exp(-x)) / x: 4-FMA Horner for x <= 0.15 (err < 1e-7), exact fallback.
inline float fast_phi1_neg_f32(float x) {
    if (__builtin_expect(x <= 0.15f, 1)) {
        float p = -0.041666668f + x * 0.008333334f;
        p = 0.16666667f + x * p;
        p = -0.5f + x * p;
        return 1.0f + x * p;
    }
    return float(-std::expm1(-double(x)) / double(x));
}

#if OWB_RAMAN_NEON
#pragma clang fp contract(fast)
// 1-cycle-latency counter-based NEON PRNG (only 2 NEON regs; 3 draws execute 100% in parallel!).
struct NeonRng4 {
    uint32x4_t ctr, inc;
    static inline float32x4_t mix_to_f(uint32x4_t x) {
        x = veorq_u32(x, vshrq_n_u32(x, 16));
        x = vmulq_u32(x, vdupq_n_u32(0x7feb352du));
        x = veorq_u32(x, vshrq_n_u32(x, 15));
        x = vmulq_u32(x, vdupq_n_u32(0x846ca68bu));
        x = veorq_u32(x, vshrq_n_u32(x, 16));
        const uint32x4_t flt = vorrq_u32(vshrq_n_u32(x, 9), vdupq_n_u32(0x3f800000u));
        return vsubq_f32(vreinterpretq_f32_u32(flt), vdupq_n_f32(0.99999994f));
    }
    inline float32x4_t draw_f() {
        ctr = vaddq_u32(ctr, inc);
        return mix_to_f(ctr);
    }
    inline void draw3(float32x4_t &u0, float32x4_t &u1, float32x4_t &u2) {
        const uint32x4_t c0 = vaddq_u32(ctr, inc);
        const uint32x4_t c1 = vaddq_u32(c0, inc);
        const uint32x4_t c2 = vaddq_u32(c1, inc);
        ctr = c2;
        u0 = mix_to_f(c0);
        u1 = mix_to_f(c1);
        u2 = mix_to_f(c2);
    }
};

// Full 24-bit reciprocal via 1 Newton-Raphson step (0 fdiv stalls!).
inline float32x4_t fast_rcp_neon(float32x4_t x) {
    float32x4_t r = vrecpeq_f32(x);
    r = vmulq_f32(r, vrecpsq_f32(x, r));
    return vmulq_f32(r, vrecpsq_f32(x, r));
}

// Fast 1-NR reciprocal (23+ bits, ~1e-7 relative error; 2 cycles throughput!).
inline float32x4_t fast_rcp1_neon(float32x4_t x) {
    float32x4_t r = vrecpeq_f32(x);
    return vmulq_f32(r, vrecpsq_f32(x, r));
}

// Fast sqrt(max(0, x)) via rsqrt + 1 NR step (0 fsqrt stalls!).
inline float32x4_t fast_sqrt_pos_neon(float32x4_t x) {
    const uint32x4_t pos = vcgtq_f32(x, vdupq_n_f32(1e-30f));
    float32x4_t r = vrsqrteq_f32(vbslq_f32(pos, x, vdupq_n_f32(1.0f)));
    r = vmulq_f32(r, vrsqrtsq_f32(vmulq_f32(x, r), r));
    return vbslq_f32(pos, vmulq_f32(x, r), vdupq_n_f32(0.0f));
}

// Zero-division minimax -ln(u) on u in (0, 1) using m in [sqrt(0.5), sqrt(2)).
// Degree-4 minimax in x = m - 1 in [-0.2929, +0.4142]; max abs err < 3e-5, 9 SIMD ops!
inline float32x4_t fast_neg_logf_neon(float32x4_t u) {
    const uint32x4_t bits = vreinterpretq_u32_f32(u);
    const uint32x4_t offset = vdupq_n_u32(0x004afb0du);
    const uint32x4_t biased = vaddq_u32(bits, offset);
    const int32x4_t e_int = vsubq_s32(vreinterpretq_s32_u32(vshrq_n_u32(biased, 23)), vdupq_n_s32(127));
    const float32x4_t e = vcvtq_f32_s32(e_int);
    const uint32x4_t m_bits = vsubq_u32(
        vorrq_u32(vandq_u32(biased, vdupq_n_u32(0x007fffffu)), vdupq_n_u32(0x3f800000u)), offset);
    const float32x4_t x = vsubq_f32(vreinterpretq_f32_u32(m_bits), vdupq_n_f32(1.0f));
    const float32x4_t x2 = vmulq_f32(x, x);
    const float32x4_t p0 = vfmaq_n_f32(vdupq_n_f32(-0.499874f), x,  0.331799f);
    const float32x4_t p1 = vfmaq_n_f32(vdupq_n_f32(-0.240733f), x,  0.167654f);
    const float32x4_t p = vfmaq_f32(p0, x2, p1);
    const float32x4_t ln_m = vfmaq_f32(x, x2, p);
    const float32x4_t ln_u = vfmaq_n_f32(ln_m, e, 0.6931471805599453f);
    return vmaxq_f32(vnegq_f32(ln_u), vdupq_n_f32(0.0f));
}

// Fast scalar -ln(u): degree-4 minimax on [sqrt(0.5), sqrt(2)), max abs err < 3e-5, ~4 cycles!
inline float fast_neg_logf_scalar(float u) {
    uint32_t bits;
    std::memcpy(&bits, &u, sizeof(bits));
    const uint32_t offset = 0x004afb0du;
    const uint32_t biased = bits + offset;
    const float e = float(int32_t(biased >> 23) - 127);
    const uint32_t m_bits = ((biased & 0x007fffffu) | 0x3f800000u) - offset;
    float m_val;
    std::memcpy(&m_val, &m_bits, sizeof(m_val));
    const float x = m_val - 1.0f;
    const float x2 = x * x;
    const float p = (-0.499874f + x * 0.331799f) + x2 * (-0.240733f + x * 0.167654f);
    const float ln_u = (x + x2 * p) + e * 0.6931471805599453f;
    return ln_u < 0.0f ? -ln_u : 0.0f;
}

// Fast scalar (cos(2*pi*u), sin(2*pi*u)) for u in (0, 1): degree-3/2 minimax, max err < 2e-5!
inline void fast_sincos_2pi_scalar(float u, float &cphi, float &sphi) {
    const float u4 = u * 4.0f;
    const float qf = std::nearbyintf(u4);
    const float t = (u4 - qf) * 1.5707963267948966f;
    const float t2 = t * t;
    const float s = t * (1.0f + t2 * (-0.1666665f + t2 * 0.0083143f));
    const float c = 1.0f + t2 * (-0.4999990f + t2 * 0.0415950f);
    const uint32_t qi = uint32_t(int32_t(qf));
    const bool swap = (qi & 1u) != 0u;
    float bs = swap ? c : s;
    float bc = swap ? s : c;
    if (qi & 2u) bs = -bs;
    if ((qi + 1u) & 2u) bc = -bc;
    sphi = bs;
    cphi = bc;
}

// Fast float32 HG + Duff ONB scalar scatter (0 double trig, 0 double sqrt!).
inline void scatter_f32_scalar(Xoshiro128 &rng, bool isotropic,
                               float om_g, float two_g, float om_g2,
                               float &dx, float &dy, float &dz) {
    const float u_g = rng.draw_f();
    const float u_phi = rng.draw_f();
    float cphi, sphi;
    fast_sincos_2pi_scalar(u_phi, cphi, sphi);
    if (isotropic) {
        const float c = 2.0f * u_g - 1.0f;
        const float s2 = 1.0f - c * c;
        const float s = s2 > 0.0f ? std::sqrt(s2) : 0.0f;
        dx = s * cphi; dy = s * sphi; dz = c;
        return;
    }
    const float inv_d = 1.0f / (om_g + two_g * u_g);
    const float a = om_g2 * inv_d;
    float om_c = (om_g * (1.0f - u_g) * inv_d) * (a + om_g);
    om_c = om_c < 0.0f ? 0.0f : (om_c > 2.0f ? 2.0f : om_c);
    const float c = 1.0f - om_c;
    const float s2 = om_c * (2.0f - om_c);
    const float s = s2 > 0.0f ? std::sqrt(s2) : 0.0f;
    const float sign = dz < 0.0f ? -1.0f : 1.0f;
    const float da = -1.0f / (sign + dz);
    const float db = dx * dy * da;
    const float ux = 1.0f + sign * dx * dx * da, uy = sign * db, uz = -sign * dx;
    const float vx = db, vy = sign + dy * dy * da, vz = -dy;
    const float sc = s * cphi, ss = s * sphi;
    const float ndx = dx * c + ux * sc + vx * ss;
    const float ndy = dy * c + uy * sc + vy * ss;
    const float ndz = dz * c + uz * sc + vz * ss;
    dx = ndx; dy = ndy; dz = ndz;
}

inline float32x4_t fast_phi1_neg_neon(float32x4_t x) {
    float32x4_t p = vfmaq_n_f32(vdupq_n_f32(-0.041666668f), x, 0.008333334f);
    p = vfmaq_f32(vdupq_n_f32(0.16666667f), x, p);
    p = vfmaq_f32(vdupq_n_f32(-0.5f), x, p);
    p = vfmaq_f32(vdupq_n_f32(1.0f), x, p);
    if (__builtin_expect(vmaxvq_f32(x) > 0.15f, 0)) {
        alignas(16) float xa[4], pa[4];
        vst1q_f32(xa, x);
        vst1q_f32(pa, p);
        for (int i = 0; i < 4; i++)
            if (xa[i] > 0.15f)
                pa[i] = float(-std::expm1(-double(xa[i])) / double(xa[i]));
        return vld1q_f32(pa);
    }
    return p;
}

// Zero-division minimax (cos(2*pi*u), sin(2*pi*u)) for u in (0, 1); max err < 2e-5!
inline void fast_sincos_2pi_neon(float32x4_t u, float32x4_t &cphi, float32x4_t &sphi) {
    const float32x4_t u4 = vmulq_n_f32(u, 4.0f);
    const float32x4_t qf = vrndnq_f32(u4);
    const float32x4_t t = vmulq_n_f32(vsubq_f32(u4, qf), 1.5707963267948966f);
    const float32x4_t t2 = vmulq_f32(t, t);

    float32x4_t s = vfmaq_n_f32(vdupq_n_f32(-0.1666665f), t2, 0.0083143f);
    s = vmulq_f32(t, vfmaq_f32(vdupq_n_f32(1.0f), t2, s));

    float32x4_t c = vfmaq_n_f32(vdupq_n_f32(-0.4999990f), t2, 0.0415950f);
    c = vfmaq_f32(vdupq_n_f32(1.0f), t2, c);

    const uint32x4_t qi = vreinterpretq_u32_s32(vcvtq_s32_f32(qf));
    const uint32x4_t swap = vtstq_u32(qi, vdupq_n_u32(1u));
    const float32x4_t bs = vbslq_f32(swap, c, s);
    const float32x4_t bc = vbslq_f32(swap, s, c);
    const uint32x4_t sin_sign = vshlq_n_u32(vandq_u32(qi, vdupq_n_u32(2u)), 30);
    const uint32x4_t cos_sign = vshlq_n_u32(vandq_u32(vaddq_u32(qi, vdupq_n_u32(1u)), vdupq_n_u32(2u)), 30);
    sphi = vreinterpretq_f32_u32(veorq_u32(vreinterpretq_u32_f32(bs), sin_sign));
    cphi = vreinterpretq_f32_u32(veorq_u32(vreinterpretq_u32_f32(bc), cos_sign));
}

// Inline zero-div HG + Duff ONB scatter for 4 lanes with compile-time Isotropic + packed v_gpar!
// v_gpar = {1 - g, 2 * g, 1 - g^2, inv_muS}
template <bool Isotropic>
inline void scatter_neon4_u(float32x4_t u_g, float32x4_t u_phi,
                            float32x4_t v_gpar,
                            float32x4_t &v_dx, float32x4_t &v_dy, float32x4_t &v_dz) {
    const float32x4_t v_one = vdupq_n_f32(1.0f);
    const float32x4_t v_two = vdupq_n_f32(2.0f);
    const float32x4_t v_zero = vdupq_n_f32(0.0f);
    const uint32x4_t v_sign_mask = vdupq_n_u32(0x80000000u);

    float32x4_t cphi, sphi;
    fast_sincos_2pi_neon(u_phi, cphi, sphi);
    if constexpr (Isotropic) {
        const float32x4_t c = vfmaq_n_f32(vdupq_n_f32(-1.0f), u_g, 2.0f);
        const float32x4_t s = fast_sqrt_pos_neon(vfmsq_f32(v_one, c, c));
        v_dx = vmulq_f32(s, cphi);
        v_dy = vmulq_f32(s, sphi);
        v_dz = c;
    } else {
        const float32x4_t v_om_g = vdupq_laneq_f32(v_gpar, 0);
        const float32x4_t denom = vfmaq_laneq_f32(v_om_g, u_g, v_gpar, 1);
        const float32x4_t inv_d = fast_rcp1_neon(denom);
        const float32x4_t a = vmulq_laneq_f32(inv_d, v_gpar, 2);
        float32x4_t om_c = vmulq_f32(vmulq_f32(vmulq_f32(v_om_g, vsubq_f32(v_one, u_g)), inv_d),
                                     vaddq_f32(a, v_om_g));
        om_c = vminq_f32(v_two, vmaxq_f32(v_zero, om_c));
        const float32x4_t c = vsubq_f32(v_one, om_c);
        const float32x4_t s = fast_sqrt_pos_neon(vmulq_f32(om_c, vsubq_f32(v_two, om_c)));
        // Duff branchless ONB with 0 fdiv!
        const float32x4_t sign = vbslq_f32(v_sign_mask, v_dz, v_one);
        const float32x4_t da = vnegq_f32(fast_rcp1_neon(vaddq_f32(sign, v_dz)));
        const float32x4_t db = vmulq_f32(vmulq_f32(v_dx, v_dy), da);
        const float32x4_t ux = vfmaq_f32(v_one, vmulq_f32(sign, vmulq_f32(v_dx, v_dx)), da);
        const float32x4_t uy = vmulq_f32(sign, db);
        const float32x4_t uz = vnegq_f32(vmulq_f32(sign, v_dx));
        const float32x4_t vx = db;
        const float32x4_t vy = vfmaq_f32(sign, vmulq_f32(v_dy, v_dy), da);
        const float32x4_t vz = vnegq_f32(v_dy);
        const float32x4_t sc = vmulq_f32(s, cphi);
        const float32x4_t ss = vmulq_f32(s, sphi);
        const float32x4_t ndx = vfmaq_f32(vfmaq_f32(vmulq_f32(v_dx, c), ux, sc), vx, ss);
        const float32x4_t ndy = vfmaq_f32(vfmaq_f32(vmulq_f32(v_dy, c), uy, sc), vy, ss);
        const float32x4_t ndz = vfmaq_f32(vfmaq_f32(vmulq_f32(v_dz, c), uz, sc), vz, ss);
        v_dx = ndx;
        v_dy = ndy;
        v_dz = ndz;
    }
}
#pragma clang fp contract(off)
#endif

// ============================================================================
// Compact ray state
// ============================================================================
struct RamanRay {
    Vec3 position;
    Vec3 direction;
    physics::Coherency2 coherency2;
    double flux = 0;
    double wavelength = 0;
    double n = 1;
    double k = 0;
    int medium_id = 0;
};

inline Vec3 unit(Vec3 v) {
    return v / norm(v);
}

inline void unpolarize(RamanRay &r) {
    r.coherency2 = unpolarized_coherency2(r.direction);
}

// ============================================================================
// Pre-interpolated wavelength coatings & fast coated transport
// ============================================================================
struct FastCoating1D {
    enum class Kind : uint8_t { None = 0, Fallback = 1, ConstTable = 2, AngleTable = 3 };
    Kind kind = Kind::None;
    bool mirror = false;
    bool zero_phase = false;
    double Rs0 = 0, Rp0 = 0, Ts0 = 0, Tp0 = 0;
    std::vector<double> cosines;
    std::vector<std::array<double, 4>> powers;
};

inline bool build_fast_coating(const PreparedPhysics &, const PreparedWave &wave,
                               const Scene &, size_t surf_idx, int reverse, FastCoating1D &out) {
    out = {};
    if (surf_idx >= wave.coatings.size())
        return false;
    const auto &binding = wave.coatings[surf_idx][reverse];
    if (binding.kind == PreparedCoating::Kind::Empty) {
        out.kind = FastCoating1D::Kind::None;
        return false;
    }
    if (binding.kind != PreparedCoating::Kind::Table || !binding.entry) {
        out.kind = FastCoating1D::Kind::Fallback;
        return true;
    }
    const auto &c = *binding.entry;
    const auto &t = c.table;
    if (t.cosines.empty() || t.wavelengths.empty()) {
        out.kind = FastCoating1D::Kind::Fallback;
        return true;
    }
    const double wl = wave.wavelength;
    const size_t nw = t.wavelengths.size();
    size_t jw = 0;
    double fw = 0.0;
    if (nw > 1) {
        jw = physics::interval(t.wavelengths, wl);
        fw = std::clamp((wl - t.wavelengths[jw]) / (t.wavelengths[jw + 1] - t.wavelengths[jw]), 0.0, 1.0);
    }
    const size_t nc = t.cosines.size();
    bool all_zero_phase = true;
    std::vector<std::array<double, 4>> rows(nc);
    for (size_t r = 0; r < nc; r++) {
        physics::TableValue tv;
        if (nw == 1) {
            tv = t.values[r * nw];
        } else {
            const auto &v0 = t.values[r * nw + jw];
            const auto &v1 = t.values[r * nw + jw + 1];
            for (int m = 0; m < 8; m++)
                tv[m] = v0[m] * (1.0 - fw) + v1[m] * fw;
        }
        for (int m = 4; m < 8; m++)
            if (tv[m] != 0.0)
                all_zero_phase = false;
        if (physics::passive_powers(tv[0], tv[1], tv[2], tv[3]) != physics::Error::Ok) {
            out.kind = FastCoating1D::Kind::Fallback;
            return true;
        }
        rows[r] = {tv[0], tv[1], c.mirror ? 0.0 : tv[2], c.mirror ? 0.0 : tv[3]};
    }
    if (!all_zero_phase) {
        out.kind = FastCoating1D::Kind::Fallback;
        return true;
    }
    out.mirror = c.mirror;
    out.zero_phase = true;
    bool constant = true;
    for (size_t r = 1; r < nc; r++) {
        if (rows[r] != rows[0]) {
            constant = false;
            break;
        }
    }
    if (constant) {
        out.kind = FastCoating1D::Kind::ConstTable;
        out.Rs0 = rows[0][0];
        out.Rp0 = rows[0][1];
        out.Ts0 = rows[0][2];
        out.Tp0 = rows[0][3];
    } else {
        out.kind = FastCoating1D::Kind::AngleTable;
        out.cosines = t.cosines;
        out.powers = std::move(rows);
    }
    return true;
}

inline bool zero_phase_coated_transport(RamanRay &r, const Hit &hit, const FastCoating1D &fc,
                                        double dn, double ci, const Constants &a, const Constants &b,
                                        double u, RamanRay *transmitted, const std::string &name) {
    const double n1 = a.n, n2 = b.n;
    const bool high = n1 > n2 && !fc.mirror;
    const double eta = n1 / n2;
    const double sin2 = eta * eta * std::max(0.0, 1.0 - ci * ci);
    const bool tir = high && sin2 >= 1.0;

    double Rs, Rp, Ts, Tp;
    if (fc.kind == FastCoating1D::Kind::ConstTable) {
        Rs = fc.Rs0; Rp = fc.Rp0; Ts = fc.Ts0; Tp = fc.Tp0;
    } else {
        const double lookup = high ? std::sqrt(std::max(0.0, 1.0 - sin2)) : ci;
        if (fc.cosines.size() == 1) {
            Rs = fc.powers[0][0]; Rp = fc.powers[0][1]; Ts = fc.powers[0][2]; Tp = fc.powers[0][3];
        } else {
            const size_t j = physics::interval(fc.cosines, lookup);
            const double f = std::clamp((lookup - fc.cosines[j]) / (fc.cosines[j + 1] - fc.cosines[j]), 0.0, 1.0);
            const auto &lo = fc.powers[j];
            const auto &hi = fc.powers[j + 1];
            Rs = lo[0] * (1.0 - f) + hi[0] * f;
            Rp = lo[1] * (1.0 - f) + hi[1] * f;
            Ts = lo[2] * (1.0 - f) + hi[2] * f;
            Tp = lo[3] * (1.0 - f) + hi[3] * f;
        }
    }

    if (tir) {
        const physics::Z ct = physics::complex_sqrt(physics::Z(1.0 - sin2, 0.0));
        const double Rs_t = std::min(1.0, Rs + Ts);
        const double Rp_t = std::min(1.0, Rp + Tp);
        physics::Amplitudes amps{
            std::sqrt(Rs_t) * ((n1 * ci - n2 * ct) / (n1 * ci + n2 * ct)),
            std::sqrt(Rp_t) * ((n2 * ci - n1 * ct) / (n2 * ci + n1 * ct)),
            0.0, 0.0};
        physics::Transport out;
        require_physics(physics::transport2(r.direction, hit.geometric_normal, n1, n2, r.coherency2,
                                            amps, r.flux, u, true, out), name);
        r.flux = out.alive ? out.flux : 0.0;
        r.direction = out.direction;
        r.n = a.n; r.k = a.k; r.medium_id = hit.before;
        return false;
    }

    const physics::Basis basis = physics::transverse_basis(r.direction, hit.geometric_normal);
    double ss, pp;
    physics::Z sp;
    if (r.coherency2.sp.real() == 0.0 && r.coherency2.sp.imag() == 0.0 &&
        r.coherency2.ss == 0.5 && r.coherency2.pp == 0.5) {
        ss = 0.5; pp = 0.5; sp = {0.0, 0.0};
    } else {
        physics::rotate2(r.coherency2, basis, ss, pp, sp);
    }

    const double pR = ss * Rs + pp * Rp;
    const double pT = ss * Ts + pp * Tp;

    auto emit_branch = [&](RamanRay &ray, bool reflect, double br_flux, double br_s, double br_p, double br_sel) {
        if (reflect) {
            ray.direction = physics::plus(r.direction, physics::scale(hit.geometric_normal, -2.0 * dn));
            ray.n = a.n; ray.k = a.k; ray.medium_id = hit.before;
        } else {
            const Vec3 nf = physics::scale(hit.geometric_normal, dn < 0.0 ? 1.0 : -1.0);
            const double ct = std::sqrt(std::max(0.0, 1.0 - sin2));
            Vec3 dt = physics::plus(physics::scale(r.direction, eta), physics::scale(nf, eta * ci - ct));
            ray.direction = physics::scale(dt, 1.0 / std::max(physics::v_norm(dt), 1e-300));
            ray.n = b.n; ray.k = b.k; ray.medium_id = hit.after;
        }
        const bool alive = br_sel > 1e-300;
        ray.flux = alive ? br_flux : 0.0;
        ray.coherency2.s = basis.s;
        ray.coherency2.p = physics::v_cross(basis.s, ray.direction);
        if (alive) {
            const double inv_sel = 1.0 / br_sel;
            ray.coherency2.ss = ss * br_s * inv_sel;
            ray.coherency2.pp = pp * br_p * inv_sel;
            ray.coherency2.sp = (sp.real() == 0.0 && sp.imag() == 0.0)
                                    ? physics::Z{0.0, 0.0}
                                    : (sp * (std::sqrt(br_s * br_p) * inv_sel));
        } else {
            ray.coherency2.ss = 0.0; ray.coherency2.pp = 0.0; ray.coherency2.sp = {0.0, 0.0};
        }
    };

    if (transmitted) {
        const double Tmax = std::max(Ts, Tp), Rmax = std::max(Rs, Rp);
        if (Tmax > 0.0 && Tmax <= 0.02 && Rmax > 0.0) {
            *transmitted = r;
            const double orig_flux = r.flux;
            emit_branch(*transmitted, false, orig_flux * std::clamp(pT, 0.0, 1.0), Ts, Tp, pT);
            emit_branch(r, true, orig_flux * std::clamp(pR, 0.0, 1.0), Rs, Rp, pR);
            return transmitted->flux > 0.0;
        }
    }

    const double survival = std::clamp(pR + pT, 0.0, 1.0);
    const bool reflected = u < (survival > 0.0 ? pR / survival : 0.0);
    emit_branch(r, reflected, r.flux * survival, reflected ? Rs : Ts, reflected ? Rp : Tp, reflected ? pR : pT);
    return false;
}

// ============================================================================
// Sample Medium, Layer, Band, Model
// ============================================================================
struct Medium {
    double n, inv_n, absorption, scattering, inv_scattering, g;
    double one_minus_g2, inv_2g;
    float f_absorption, f_scattering, f_inv_scattering, f_g, f_one_minus_g2, f_one_minus_g, f_2g;
};

struct Layer {
    double start, end, dz, inv_dz;
    float f_start, f_end, f_dz, f_inv_dz;
    int first, count;
    Grid strength;
};

struct Band {
    const PreparedWave *wave;
    std::vector<Medium> media;
    std::vector<std::array<FastCoating1D, 2>> coatings;
};

struct Counters {
    uint64_t histories = 0, steps = 0, edges = 0, entered = 0, truncated = 0, internalRoulette = 0;
    uint64_t pumpSplits = 0;
    void add(const Counters &o) {
        histories += o.histories;
        steps += o.steps;
        edges += o.edges;
        entered += o.entered;
        truncated += o.truncated;
        internalRoulette += o.internalRoulette;
        pumpSplits += o.pumpSplits;
    }
};

struct RatioError {
    std::array<double, batches> values{};
    int n = 0;
    void omit(double numerator, double denominator) {
        if (denominator > 0)
            values[n++] = numerator / denominator;
    }
    bool compute(double &out) const {
        if (n != batches)
            return false;
        const double mean = std::accumulate(values.begin(), values.end(), 0.) / batches;
        if (!(mean > 0))
            return false;
        double variance = 0;
        for (double v : values)
            variance += (v - mean) * (v - mean);
        out = std::sqrt(variance * (batches - 1) / batches);
        return true;
    }
};

struct Model {
    const Scene &scene;
    const FastSceneData &fast;
    const PreparedPhysics &prepared;
    const std::atomic<bool> &cancel;
    Vec3 origin, normal;
    Mat3 frame;
    bool identity_frame = false;
    bool all_scattering = true;
    double half, thickness = 0, etendue = 0, depth;
    float f_half = 0, f_bucketScale = 0;
    float f_inner_half = 0, f_uniform_scale = 0, f_x0 = 0, f_4B = 0;
    float f_A2 = 0, f_A = 0, f_outer_div_2B = 0, f_outer = 0, f_hi_base = 0;
    Grid xEdges, widths, inverseArea;
    std::vector<float> f_xEdges, f_xEdges_lut, f_widths;
    static constexpr int bins = 4096;
    std::array<uint8_t, bins> lateralIndex;
    bool fast_lat_lut = false;
    double bucketScale;
    int nx, nz = 0, cells;
    bool maps, paths, paired, hasFiber = false;
    int comparisonObject = 0;
    std::vector<Layer> layers;
    std::vector<Band> bands;
    const GlassGrid *glass = nullptr;
    GlassGrid owned_glass;
    std::vector<int> receivers, layerAt;
    std::vector<bool> selected;
    Grid cumulative, zEdges{0};
    struct Cone {
        double full, outer, wide, narrow;
    };
    std::vector<Cone> cones;
    Source pump;
    FastSource fast_pump;

    Model(const Scene &s, const FastSceneData &f, const PreparedPhysics &p, const std::atomic<bool> &c,
          const Json &q, RamanScratch *scratch, uint64_t scene_gen)
        : scene(s), fast(f), prepared(p), cancel(c), selected(s.detectors.size(), false) {
        if (!s.grins.empty())
            throw std::runtime_error("Raman transport does not support GRIN rods.");
        if (s.sources.size() != 1)
            throw std::runtime_error("Choose one pump source.");
        const auto &sample = q.at("sample");
        origin = read_vec(sample.at("origin"));
        normal = unit(read_vec(sample.at("normal")));
        const Vec3 u = unit(cross(std::abs(normal.y) < .99 ? Vec3{0, 1, 0} : Vec3{0, 0, 1}, normal));
        const Vec3 v = cross(normal, u);
        frame.v = {u.x, v.x, normal.x, u.y, v.y, normal.y, u.z, v.z, normal.z};
        identity_frame = is_identity_mat(frame);
        half = sample.at("width").get<double>() / 2;
        f_half = float(half);
        depth = q.at("depthMm");
        nx = q.at("grid");
        maps = q.at("maps");
        paths = q.at("paths");
        paired = q.value("paired", false);
        comparisonObject = q.value("comparisonObject", 0);
        if (nx < 8 || nx > 64 || !(half > 0))
            throw std::runtime_error("Invalid Raman volume.");
        const double innerHalf = std::min(half, 2.);
        const int outer = nx / 4;
        for (int i = 0; i <= nx; i++) {
            const double x = (2. * i / nx - 1) * innerHalf;
            const double excess = double(std::max(0, outer - std::min(i, nx - i))) / outer;
            xEdges.push_back(x + std::copysign((half - innerHalf) * excess * excess, x));
            f_xEdges.push_back(float(xEdges.back()));
            if (i) {
                widths.push_back(xEdges[i] - xEdges[i - 1]);
                f_widths.push_back(float(widths.back()));
            }
        }
        for (double dy : widths)
            for (double dx : widths)
                inverseArea.push_back(1 / (dx * dy));
        const double A_g = (2.0 * double(outer) / double(nx)) * innerHalf;
        const double B_g = half - innerHalf;
        const double x0_g = (1.0 - 2.0 * double(outer) / double(nx)) * innerHalf;
        const bool has_quad_g = (B_g > 1e-12);
        f_inner_half = float(innerHalf);
        f_uniform_scale = float(double(nx) / (2.0 * innerHalf));
        f_x0 = has_quad_g ? float(x0_g) : float(half + 1.0);
        f_4B = float(4.0 * B_g);
        f_A2 = float(A_g * A_g);
        f_A = float(A_g);
        f_outer_div_2B = has_quad_g ? float(double(outer) / (2.0 * B_g)) : 0.0f;
        f_outer = float(outer);
        f_hi_base = float(nx - outer);
        bucketScale = bins / (2 * half);
        f_bucketScale = float(bucketScale);
        f_xEdges_lut = f_xEdges;
        f_xEdges_lut[nx] = std::numeric_limits<float>::infinity();
        double min_w = INF;
        for (double w : widths) min_w = std::min(min_w, w);
        fast_lat_lut = (2.0 * half / double(bins)) < min_w * 0.99;
        for (int i = 0, j = 0; i < bins; i++) {
            const double x = i / bucketScale - half;
            while (j + 1 < nx && x >= xEdges[j + 1])
                ++j;
            lateralIndex[i] = uint8_t(j);
        }
        for (auto &row : sample.at("layers"))
            thickness += row.at("thickness").get<double>();
        double z = 0;
        for (auto &row : sample.at("layers")) {
            double t = row.at("thickness");
            int count = std::max(1, int(std::round(nx * t / thickness)));
            double dz = t / count;
            layers.push_back({z, z + t, dz, 1.0 / dz, float(z), float(z + t), float(dz), float(1.0 / dz),
                              nz, count, row.at("strengths").get<Grid>()});
            for (int j = 1; j <= count; j++) {
                layerAt.push_back(int(layers.size() - 1));
                zEdges.push_back(z + t * j / count);
            }
            nz += count;
            z += t;
        }
        if (layers.empty() || layers.size() > 8 || nz > 72)
            throw std::runtime_error("Invalid sample layers.");
        cells = nx * nx * nz;
        const size_t n_surfs = scene.surfaces.size();
        for (auto &wl : q.at("waves")) {
            const PreparedWave *pw = &prepared.wave(wl.get<double>());
            Band b{pw, {}, {}};
            for (auto &m : q.at("optics").at(bands.size())) {
                const double n_v = m.at("n"), muA = m.at("muA"), muS = m.at("muS"), g_v = m.at("g");
                if (muS <= 0.0)
                    all_scattering = false;
                const double om_g2 = 1.0 - g_v * g_v;
                b.media.push_back({n_v, 1.0 / n_v, muA, muS, muS > 0 ? 1.0 / muS : 0.0, g_v,
                                   om_g2, g_v > 1e-8 ? 0.5 / g_v : 0.0,
                                   float(muA), float(muS), muS > 0 ? float(1.0 / muS) : 0.0f,
                                   float(g_v), float(om_g2), float(1.0 - g_v), float(2.0 * g_v)});
            }
            if (b.media.size() != layers.size())
                throw std::runtime_error("Missing optical data.");
            b.coatings.resize(n_surfs);
            for (size_t si = 0; si < n_surfs; si++) {
                build_fast_coating(prepared, *pw, scene, si, 0, b.coatings[si][0]);
                build_fast_coating(prepared, *pw, scene, si, 1, b.coatings[si][1]);
            }
            bands.push_back(std::move(b));
        }
        const size_t peaks = sample.at("peaks").size();
        if (peaks == 0 || peaks > 16 || bands.size() <= peaks || bands.size() > 33)
            throw std::runtime_error("Invalid peak count.");
        for (auto &l : layers)
            if (l.strength.size() != peaks)
                throw std::runtime_error("Missing line strengths.");
        if (q.contains("glass") && !q.at("glass").empty()) {
            std::vector<int> ids;
            ids.reserve(q.at("glass").size());
            for (const auto &obj : q.at("glass"))
                ids.push_back(obj.at("object").get<int>());
            if (scratch && scratch->glass_gen == scene_gen && scratch->glass_grid_nx == nx &&
                scratch->glass_ids == ids) {
                glass = &scratch->cached_glass;
            } else if (scratch) {
                scratch->cached_glass.prepare(scene, q.at("glass"), nx);
                scratch->glass_gen = scene_gen;
                scratch->glass_grid_nx = nx;
                scratch->glass_ids = std::move(ids);
                glass = &scratch->cached_glass;
            } else {
                owned_glass.prepare(scene, q.at("glass"), nx);
                glass = &owned_glass;
            }
        } else {
            glass = &owned_glass;
        }
        pump = s.sources.front();
        pump.wavelengths = {bands.front().wave->wavelength};
        pump.cdf = {1};
        pump.sampling = "random";
        fast_pump = fast.src_meta.front();
        fast_pump.is_sobol = false;
        fast_pump.single_wl = true;
        fast_pump.wl0 = bands.front().wave->wavelength;
        fast_pump.src = &pump;
        if (fast_pump.ambient_only)
            fast_pump.ambient_mat = prepared.material(*bands.front().wave, 0);

        for (auto &id : q.at("detectors")) {
            int i = 0;
            for (const auto &d : s.detectors) {
                if (d.object == id) {
                    if (owner(s.solids, d.primitive.origin) != 0)
                        throw std::runtime_error("Place Raman receivers in air.");
                    const double a = std::min(1., d.fiber_na);
                    etendue += d.fiber_na < 0 ? 2 * physics::PI * d.width * d.height
                                              : physics::PI * physics::PI * .25 * d.width * d.width * a * a;
                    receivers.push_back(i);
                    cumulative.push_back(etendue);
                    selected[i] = true;
                    hasFiber |= d.fiber_na >= 0;
                    double full = d.fiber_na < 0 ? 1 : a;
                    double distance = norm(origin - d.primitive.origin);
                    double wide = std::min(full, half / std::max(distance, HIT_EPS));
                    if (wide > full * .35)
                        wide = full;
                    cones.push_back({full, std::min(full, wide * 4), wide, wide * .15});
                    break;
                }
                ++i;
            }
        }
        if (receivers.size() != q.at("detectors").size())
            throw std::runtime_error("Missing Raman detector in prepared scene.");
        if (!(etendue > 0))
            throw std::runtime_error("No collecting area or numerical aperture.");
        validate_placement();
    }

    inline Vec3 local(Vec3 p) const {
        const Vec3 rel = vsub(p, origin);
        return identity_frame ? rel : to_local(rel, frame);
    }
    inline Vec3 local_dir(Vec3 d) const {
        return identity_frame ? d : to_local(d, frame);
    }
    inline Vec3 world(Vec3 p) const {
        return identity_frame ? Vec3{origin.x + p.x, origin.y + p.y, origin.z + p.z}
                              : (origin + to_world(p, frame));
    }
    inline Vec3 world_dir(Vec3 d) const {
        return identity_frame ? d : to_world(d, frame);
    }
    inline bool inside(Vec3 p) const {
        return std::abs(p.x) <= half + HIT_EPS && std::abs(p.y) <= half + HIT_EPS && p.z >= -HIT_EPS &&
               p.z <= thickness + HIT_EPS;
    }

    void validate_placement() const {
        if (inside(local(pump.origin)))
            throw std::runtime_error("Move the laser outside the sample.");
        auto overlap = [&](Vec3 center, Vec3 x, Vec3 y, Vec3 z) {
            Vec3 q = local(center);
            x = local_dir(x); y = local_dir(y); z = local_dir(z);
            auto radius = [&](int a) { return std::abs(x[a]) + std::abs(y[a]) + std::abs(z[a]); };
            return std::abs(q.x) < half + radius(0) && std::abs(q.y) < half + radius(1) &&
                   q.z + radius(2) > -HIT_EPS && q.z - radius(2) < thickness + HIT_EPS;
        };
        for (auto &d : scene.detectors)
            if (overlap(d.primitive.origin, to_world({d.width / 2, 0, 0}, d.primitive.R),
                        to_world({0, d.height / 2, 0}, d.primitive.R), {}))
                throw std::runtime_error("Detector touches the sample. Leave an air gap or move the detector.");
        for (auto &s : scene.solids) {
            const auto &b = s.bounds;
            const Vec3 h = (b.high - b.low) * .5;
            if (!b.valid || overlap((b.high + b.low) * .5, {h.x, 0, 0}, {0, h.y, 0}, {0, 0, h.z}))
                throw std::runtime_error("Solid bounds overlap the Raman volume. Leave an air gap or reduce the sample width.");
        }
        for (auto &p : scene.primitives)
            if (p.volume < 0) {
                if (p.kind != GeometryKind::Plane)
                    throw std::runtime_error("Unsupported free surface near Raman volume.");
                double x = p.aperture_kind == ApertureKind::Rectangle ? p.width / 2 : p.aperture;
                double y = p.aperture_kind == ApertureKind::Rectangle ? p.height / 2 : p.aperture;
                if (!std::isfinite(x + y) ||
                    overlap(p.origin, to_world({x, 0, 0}, p.R), to_world({0, y, 0}, p.R), {}))
                    throw std::runtime_error("Surface bounds overlap Raman sample.");
            }
    }

    inline int ix_fast(float rx) const {
        const float ar = std::abs(rx);
        if (__builtin_expect(ar <= f_x0, 1))
            return std::clamp(int((rx + f_inner_half) * f_uniform_scale), 0, nx - 1);
        const float oe = (std::sqrt(f_A2 + f_4B * (ar - f_x0)) - f_A) * f_outer_div_2B;
        const float idx_f = rx >= 0.0f ? (f_hi_base + oe) : (f_outer - oe);
        return std::clamp(int(idx_f), 0, nx - 1);
    }
    inline int ix_f32(float rx) const {
        const int b = std::clamp(int((rx + f_half) * f_bucketScale), 0, bins - 1);
        int i = lateralIndex[b];
        i += int(rx >= f_xEdges_lut[i + 1]);
        if (__builtin_expect(!fast_lat_lut, 0))
            while (rx >= f_xEdges_lut[i + 1]) ++i;
        return i;
    }
    inline int iz_f32(const Layer &l, float rz) const {
        return l.first + std::clamp(int((rz - l.f_start) * l.f_inv_dz), 0, l.count - 1);
    }
    inline int ix(double x) const {
        int i = lateralIndex[std::clamp(int((x + half) * bucketScale), 0, bins - 1)];
        while (i > 0 && x < xEdges[i]) --i;
        while (i + 1 < nx && x >= xEdges[i + 1]) ++i;
        return i;
    }
    inline int iz(const Layer &l, double z) const {
        return l.first + std::clamp(int((z - l.start) * l.inv_dz), 0, l.count - 1);
    }

    template <class T>
    inline void deposit3d_tracked(T *__restrict__ grid, int li, Vec3 p, Vec3 d, double length,
                                  double weight, double mu, double integral,
                                  int &cx, int &cy, int &cz) const {
        const Layer &l = layers[li];
        const int stride_y = nx, stride_z = nx * nx;
        int x = cx, y = cy, z = cz;
        int idx = z * stride_z + y * stride_y + x;
        const Vec3 end{p.x + d.x * length, p.y + d.y * length, p.z + d.z * length};
        const double zlo = l.start + (z - l.first) * l.dz;
        const double zhi = zlo + l.dz;
        if (end.x >= xEdges[x] && end.x <= xEdges[x + 1] &&
            end.y >= xEdges[y] && end.y <= xEdges[y + 1] &&
            end.z >= zlo && end.z <= zhi) {
            grid[idx] += T(integral);
            return;
        }
        const int sx = d.x < 0 ? -1 : 1, sy = d.y < 0 ? -1 : 1, sz = d.z < 0 ? -1 : 1;
        const double invDx = d.x == 0 ? 0.0 : 1.0 / d.x;
        const double invDy = d.y == 0 ? 0.0 : 1.0 / d.y;
        const double invDz = d.z == 0 ? 0.0 : 1.0 / d.z;
        double tx = d.x == 0 ? INF : (xEdges[x + (sx > 0)] - p.x) * invDx;
        double ty = d.y == 0 ? INF : (xEdges[y + (sy > 0)] - p.y) * invDy;
        double tz = d.z == 0 ? INF : ((z - l.first + (sz > 0)) * l.dz + l.start - p.z) * invDz;
        const double aInvX = std::abs(invDx), aInvY = std::abs(invDy), dtz = l.dz * std::abs(invDz);
        double paid = 0;
        const int z_end = l.first + l.count;
        for (;;) {
            int axis;
            double t;
            if (tx < ty) {
                if (tx < tz) { axis = 0; t = tx; }
                else         { axis = 2; t = tz; }
            } else {
                if (ty < tz) { axis = 1; t = ty; }
                else         { axis = 2; t = tz; }
            }
            if (t >= length) {
                grid[idx] += T(integral - paid);
                break;
            }
            const double sum = std::clamp(mu > 0 ? weight * t * phi1_neg_exact(mu * t) : weight * t,
                                          paid, integral);
            grid[idx] += T(sum - paid);
            paid = sum;
            if (axis == 0) {
                x += sx;
                if (x < 0 || x >= nx) { grid[idx] += T(integral - paid); x -= sx; break; }
                tx += widths[x] * aInvX;
                idx += sx;
            } else if (axis == 1) {
                y += sy;
                if (y < 0 || y >= nx) { grid[idx] += T(integral - paid); y -= sy; break; }
                ty += widths[y] * aInvY;
                idx += sy * stride_y;
            } else {
                z += sz;
                if (z < l.first || z >= z_end) { grid[idx] += T(integral - paid); z -= sz; break; }
                tz += dtz;
                idx += sz * stride_z;
            }
        }
        cx = x; cy = y; cz = z;
    }

    inline void deposit2d_xz(double *__restrict__ map2d, int li, Vec3 p, Vec3 d, double length,
                             double weight, double mu, double integral, int &cx, int &cz) const {
        const Layer &l = layers[li];
        int x = cx, z = cz;
        int idx = z * nx + x;
        const double ex = p.x + d.x * length, ez = p.z + d.z * length;
        const double zlo = l.start + (z - l.first) * l.dz, zhi = zlo + l.dz;
        if (ex >= xEdges[x] && ex <= xEdges[x + 1] && ez >= zlo && ez <= zhi) {
            map2d[idx] += integral;
            return;
        }
        const int sx = d.x < 0 ? -1 : 1, sz = d.z < 0 ? -1 : 1;
        const double invDx = d.x == 0 ? 0.0 : 1.0 / d.x;
        const double invDz = d.z == 0 ? 0.0 : 1.0 / d.z;
        double tx = d.x == 0 ? INF : (xEdges[x + (sx > 0)] - p.x) * invDx;
        double tz = d.z == 0 ? INF : ((z - l.first + (sz > 0)) * l.dz + l.start - p.z) * invDz;
        const double aInvX = std::abs(invDx), dtz = l.dz * std::abs(invDz);
        double paid = 0;
        const int z_end = l.first + l.count;
        for (;;) {
            const bool hit_x = tx < tz;
            const double t = hit_x ? tx : tz;
            if (t >= length) { map2d[idx] += integral - paid; break; }
            const double sum = std::clamp(mu > 0 ? weight * t * phi1_neg_exact(mu * t) : weight * t,
                                          paid, integral);
            map2d[idx] += sum - paid;
            paid = sum;
            if (hit_x) {
                x += sx;
                if (x < 0 || x >= nx) { map2d[idx] += integral - paid; x -= sx; break; }
                tx += widths[x] * aInvX;
                idx += sx;
            } else {
                z += sz;
                if (z < l.first || z >= z_end) { map2d[idx] += integral - paid; z -= sz; break; }
                tz += dtz;
                idx += sz * nx;
            }
        }
        cx = x; cz = z;
    }

    inline RamanRay generate_pump_fast(uint64_t seed_val, uint64_t seed_mix, uint32_t id) const {
        const FastSource &fs = fast_pump;
        const double d0 = double(pcg32_fast0(seed_mix, id, 0)) * (1.0 / 4294967296.0);
        const double d1 = double(pcg32_fast0(seed_mix, id, 1)) * (1.0 / 4294967296.0);
        const double d2 = physics::uniform(seed_val, id, 0, 0, 1);
        const double d3 = physics::uniform(seed_val, id, 0, 1, 1);

        double x0, y0;
        if (fs.xy_ellipse) {
            const double sr = std::sqrt(d0), phi = (2.0 * physics::PI) * d1;
            double sp, cp;
#ifdef __APPLE__
            __sincos(phi, &sp, &cp);
#else
            sp = std::sin(phi); cp = std::cos(phi);
#endif
            x0 = sr * cp * fs.sx; y0 = sr * sp * fs.sy;
        } else {
            x0 = (2.0 * d0 - 1.0) * fs.sx; y0 = (2.0 * d1 - 1.0) * fs.sy;
        }

        RamanRay r;
        r.position = fs.identity_R
            ? Vec3{fs.origin.x + x0, fs.origin.y + y0, fs.origin.z}
            : (to_world({x0, y0, 0.0}, fs.R) + fs.origin);
        r.wavelength = fs.wl0;
        r.flux = fs.power / double(fs.count);

        if (fs.ambient_only) {
            r.n = fs.ambient_mat.n; r.k = fs.ambient_mat.k; r.medium_id = 0;
        } else {
            const int own = owner(scene.solids, r.position);
            const Constants mat = prepared.material(*bands.front().wave, own);
            r.n = mat.n; r.k = mat.k; r.medium_id = own;
        }

        if (fs.collimated) {
            r.direction = fs.fixed_dir; r.coherency2 = fs.fixed_coh2;
        } else if (fs.has_fiber) {
            if (r.k != 0.0) throw std::runtime_error("Fiber emission requires a transparent ambient medium");
            const auto f = optical_fiber::cone(
                d2, d3, fs.fiber_na, r.n,
                fs.fiber_radiance ? optical_fiber::Launch::UniformRadiance
                                  : optical_fiber::Launch::UniformSolidAngle);
            r.direction = fs.identity_R ? Vec3{f.x, f.y, f.z} : to_world({f.x, f.y, f.z}, fs.R);
            r.coherency2 = unpolarized_coherency2(r.direction);
        } else {
            double a0, b0;
            if (fs.ab_ellipse) {
                const double sr = std::sqrt(d2), phi = (2.0 * physics::PI) * d3;
                double sp, cp;
#ifdef __APPLE__
                __sincos(phi, &sp, &cp);
#else
                sp = std::sin(phi); cp = std::cos(phi);
#endif
                a0 = sr * cp * fs.tx; b0 = sr * sp * fs.ty;
            } else {
                a0 = (2.0 * d2 - 1.0) * fs.tx; b0 = (2.0 * d3 - 1.0) * fs.ty;
            }
            const double inv_n = 1.0 / std::sqrt(a0 * a0 + b0 * b0 + 1.0);
            const Vec3 ld{a0 * inv_n, b0 * inv_n, inv_n};
            r.direction = fs.identity_R ? ld : to_world(ld, fs.R);
            r.coherency2 = unpolarized_coherency2(r.direction);
        }
        return r;
    }

    inline RamanRay reverse_source(Xoshiro128 &rng, const Band &band) const {
        size_t k = 0;
        if (receivers.size() > 1) {
            const double target_e = rng.draw() * etendue;
            k = size_t(std::lower_bound(cumulative.begin(), cumulative.end(), target_e) - cumulative.begin());
            if (k >= receivers.size()) k = receivers.size() - 1;
        }
        const int di = receivers[k];
        const Detector &d = scene.detectors[di];
        const FastDetector &fd = fast.det_meta[di];
        const bool fiber = d.fiber_na >= 0;
        Vec3 p;
        if (fiber) {
            const double a = d.width * 0.5 * std::sqrt(rng.draw());
            double sp, cp;
#ifdef __APPLE__
            __sincos(2.0 * physics::PI * rng.draw(), &sp, &cp);
#else
            const double phi = 2.0 * physics::PI * rng.draw();
            sp = std::sin(phi); cp = std::cos(phi);
#endif
            p = {a * cp, a * sp, 0};
        } else {
            p = {(rng.draw() - 0.5) * d.width, (rng.draw() - 0.5) * d.height, 0};
        }
        const auto [full, outer, wide, narrow] = cones[k];
        double na = full, weight = 1.0;
        if (wide < full) {
            const double component = rng.draw();
            na = component < .25 ? full : component < .5 ? outer : component < .75 ? wide : narrow;
        }
        const double radius = rng.draw(), azimuth = rng.draw();
        const double sinMax = std::min(1.0, na);
        const double sin2 = radius * sinMax * sinMax;
        const double cos_t = std::sqrt(std::max(0.0, 1.0 - sin2));
        const double sin_t = std::sqrt(std::max(0.0, sin2));
        double sa, ca;
#ifdef __APPLE__
        __sincos(2.0 * physics::PI * azimuth, &sa, &ca);
#else
        const double az = 2.0 * physics::PI * azimuth;
        sa = std::sin(az); ca = std::cos(az);
#endif
        Vec3 dir{sin_t * ca, sin_t * sa, cos_t};
        if (wide < full) {
            auto ratio = [&](double limit) { return sin2 < limit * limit ? full * full / (limit * limit) : 0.0; };
            weight = 4.0 / (1.0 + ratio(outer) + ratio(wide) + ratio(narrow));
        }
        if (!fiber && rng.draw() < 0.5) dir.z = -dir.z;

        RamanRay r;
        r.wavelength = band.wave->wavelength;
        r.flux = etendue * weight;
        r.position = fd.identity_R
            ? Vec3{d.primitive.origin.x + p.x, d.primitive.origin.y + p.y, d.primitive.origin.z}
            : (to_world(p, d.primitive.R) + d.primitive.origin);
        r.direction = fd.identity_R ? dir : to_world(dir, d.primitive.R);
        r.n = 1.0; r.k = 0.0; r.medium_id = 0;

        if (fiber) {
            const double nc = d.fiber_core_index;
            const double ci = std::clamp(dir.z, 0.0, 1.0);
            const double st2 = std::max(0.0, 1.0 - ci * ci) / (nc * nc);
            const double ct = std::sqrt(std::max(0.0, 1.0 - st2));
            const double rs = (ci - nc * ct) / (ci + nc * ct);
            const double rp = (nc * ci - ct) / (nc * ci + ct);
            const double ts = std::max(0.0, 1.0 - rs * rs);
            const double tp = std::max(0.0, 1.0 - rp * rp);
            const auto b = physics::transverse_basis(r.direction, fd.outward);
            r.flux *= (ts + tp) * 0.5;
            if (r.flux > 0)
                r.coherency2 = {b.s, b.p, ts / (ts + tp), tp / (ts + tp), {}};
            else
                r.coherency2 = {b.s, b.p, 0.5, 0.5, {}};
        } else {
            unpolarize(r);
        }
        return r;
    }

    inline double entry(Vec3 p, Vec3 d, int &face) const {
        if ((d.z >= 0.0 && p.z > thickness) || (d.z <= 0.0 && p.z < 0.0)) return INF;
        if ((d.x >= 0.0 && p.x > half) || (d.x <= 0.0 && p.x < -half)) return INF;
        if ((d.y >= 0.0 && p.y > half) || (d.y <= 0.0 && p.y < -half)) return INF;

        double near = -INF, far = INF;
        if (d.x == 0.0) { if (p.x < -half || p.x > half) return INF; }
        else {
            const double inv = 1.0 / d.x;
            double t0 = (-half - p.x) * inv, t1 = (half - p.x) * inv;
            if (t0 > t1) std::swap(t0, t1);
            if (t0 > near) { near = t0; face = -1; }
            far = std::min(far, t1);
        }
        if (d.y == 0.0) { if (p.y < -half || p.y > half) return INF; }
        else {
            const double inv = 1.0 / d.y;
            double t0 = (-half - p.y) * inv, t1 = (half - p.y) * inv;
            if (t0 > t1) std::swap(t0, t1);
            if (t0 > near) { near = t0; face = -1; }
            far = std::min(far, t1);
        }
        if (far < near) return INF;
        if (d.z == 0.0) { if (p.z < 0.0 || p.z > thickness) return INF; }
        else {
            const double inv = 1.0 / d.z;
            double t0 = (0.0 - p.z) * inv, t1 = (thickness - p.z) * inv;
            if (t0 > t1) std::swap(t0, t1);
            if (t0 > near) { near = t0; face = d.z > 0.0 ? 0 : int(layers.size() - 1); }
            far = std::min(far, t1);
        }
        return near > HIT_EPS && far >= near ? near : INF;
    }

    inline bool boundary(RamanRay &r, double n, Xoshiro128 &rng) const {
        if (r.n == n) return true;
        const double dn = vdot(r.direction, normal);
        const double ci = std::clamp(std::abs(dn), 0.0, 1.0);
        physics::Transport out;
        require_physics(
            bare_transport2_fast(r.direction, normal, r.n, n, dn, ci, r.coherency2, r.flux, rng.draw(), out),
            "Sample refraction");
        r.direction = out.direction;
        if (!out.alive) r.flux = 0;
        if (!out.reflected) r.n = n;
        return !out.reflected;
    }

    inline bool optic(RamanRay &r, const Hit &hit, const Band &band, Xoshiro128 &rng,
                      RamanRay *transmitted) const {
        const int i = hit.primitive;
        const auto &pm = fast.prim_meta[i];
        if (pm.interaction == InteractionKind::Absorbing) { r.flux = 0; return false; }
        if (pm.interaction == InteractionKind::Reflective) {
            physics::pec2(r.direction, hit.normal, r.coherency2, r.direction);
            return false;
        }
        const auto a = prepared.material(*band.wave, hit.before);
        const auto b = prepared.material(*band.wave, hit.after);
        const double dn = vdot(r.direction, hit.geometric_normal);
        const double ci = std::min(1.0, std::abs(dn));
        const bool reverse = dn * pm.inward_sign < 0.0;

        if (pm.has_exteriors) {
            const auto &surface = scene.surfaces[i];
            auto exterior = [&](int own) {
                return std::find(surface.exteriors.begin(), surface.exteriors.end(), own) != surface.exteriors.end();
            };
            const bool entering = exterior(hit.before) && hit.after == surface.volume;
            const bool leaving = exterior(hit.after) && hit.before == surface.volume;
            if (!(entering || leaving) || reverse != leaving)
                throw std::runtime_error(surface.name + ": sampled coating boundary does not match calibration");
        }

        if (!pm.has_coating) {
            physics::Transport out;
            require_physics(bare_transport2_fast(r.direction, hit.geometric_normal, a.n, b.n, dn, ci,
                                                 r.coherency2, r.flux, rng.draw(), out),
                            scene.surfaces[i].name);
            r.flux = out.alive ? out.flux : 0.0;
            r.direction = out.direction;
            const auto next = out.reflected ? a : b;
            r.n = next.n; r.k = next.k; r.medium_id = out.reflected ? hit.before : hit.after;
            return false;
        }

        const auto &fc = band.coatings[i][int(reverse)];
        if (fc.kind == FastCoating1D::Kind::ConstTable || fc.kind == FastCoating1D::Kind::AngleTable) {
            return zero_phase_coated_transport(r, hit, fc, dn, ci, a, b, rng.draw(), transmitted,
                                               scene.surfaces[i].name);
        }

        physics::Amplitudes amps = prepared.evaluate(*band.wave, i, ci, a.n, b.n, reverse);
        const double u = rng.draw();
        auto propagate = [&](RamanRay &ray, const physics::Amplitudes &coeff) {
            physics::Transport out;
            require_physics(physics::transport2(ray.direction, hit.geometric_normal, a.n, b.n, ray.coherency2,
                                                coeff, ray.flux, u, true, out),
                            scene.surfaces[i].name);
            ray.flux = out.alive ? out.flux : 0;
            ray.direction = out.direction;
            const auto next = out.reflected ? a : b;
            ray.n = next.n; ray.k = next.k; ray.medium_id = out.reflected ? hit.before : hit.after;
        };
        if (transmitted) {
            const double T = std::max(physics::abs2(amps.ts), physics::abs2(amps.tp));
            const double R = std::max(physics::abs2(amps.rs), physics::abs2(amps.rp));
            if (T > 0 && T <= .02 && R > 0) {
                *transmitted = r;
                auto pass = amps; pass.rs = pass.rp = 0;
                propagate(*transmitted, pass);
                amps.ts = amps.tp = 0;
                propagate(r, amps);
                return transmitted->flux > 0;
            }
        }
        propagate(r, amps);
        return false;
    }
};

// ============================================================================
// Wavefront packet types
// ============================================================================
enum class TissueMode : uint8_t {
    AdjointDepositF32 = 0,
    AdjointDepositF64 = 1,
    ForwardPumpNoMap = 2,
    ForwardPumpMap = 3,
    ForwardStokesOD = 4,
};

// Compact 88-byte TissueRay (down from 240B: Coherency2 moved to WavefrontRunner::coh_pool!).
struct TissueRay {
    float px, py, pz;
    float dx, dy, dz;
    double flux;
    double init_flux;
    double birth_sum;
    float birth_x, birth_y, birth_z;
    float incidence;
    uint32_t rs[2];
    uint32_t bs[2];
    int steps;
    int16_t slot;
    int16_t coh_idx;
    int8_t li;
    int8_t birth_layer;
    uint8_t splits;
    uint8_t flags; // bit 0: depolarized, bit 1: capture
    int16_t bounces;
    inline bool depolarized() const { return (flags & 1u) != 0u; }
    inline bool capture() const { return (flags & 2u) != 0u; }
    inline void set_depolarized(bool v) { if (v) flags |= 1u; else flags &= ~1u; }
    inline void set_capture(bool v) { if (v) flags |= 2u; else flags &= ~2u; }
};

struct ExitedRay {
    RamanRay ray;
    Xoshiro128 rng;
    Xoshiro128 birth;
    double birth_sum;
    double birth_x, birth_y, birth_z;
    int birth_layer;
    int steps;
    int slot;
    int splits;
    int bounces;
    double incidence;
    bool capture;
};

struct BirthRecord {
    double sum = 0;
    int layer = -1;
    Vec3 point{};
    std::vector<Vec3> pumpPath;
    bool hasPath = false;
};

struct SubBatch {
    double *grid = nullptr;
    float *fgrid = nullptr;
    Grid *glassField = nullptr;
    std::vector<double> layerTrack;
    std::vector<double> generated, detected, depthSignal;
    std::vector<double> originMap;
    std::vector<FiberBudget> fiber;
    std::unique_ptr<Incidence> laserIncidence, stokesIncidence;
    double elastic = 0, target = 0;
    uint64_t accepted = 0;
    Counters stats;
    std::vector<PathOut> paths;
};

struct Batch {
    Grid generated, detected, depthSignal, originMap;
    std::unique_ptr<Incidence> laserIncidence, stokesIncidence;
    double elastic = 0, target = 0;
    uint64_t accepted = 0;
    Counters stats;
    std::vector<FiberBudget> fiber;
    std::vector<PathOut> paths;
};

inline double total(const Grid &x) { return std::accumulate(x.begin(), x.end(), 0.); }
inline void add(Grid &dest, const Grid &src) {
    const size_t n = dest.size();
    double *__restrict__ d = dest.data();
    const double *__restrict__ s = src.data();
    for (size_t i = 0; i < n; i++) d[i] += s[i];
}
template <class T>
inline void add_raw(T *__restrict__ d, const T *__restrict__ s, size_t n) {
    for (size_t i = 0; i < n; i++) d[i] += s[i];
}

// ============================================================================
// Wavefront Runner: register-clean 4-wide NEON v3 + thin-layer scalar fast path
// ============================================================================
struct WavefrontRunner {
    static constexpr int W = 512;
    const Model &m;
    Scene &worker;
    const Band *band;
    const bool is_pump_band;
    SubBatch &sb;
    struct ExactPosDir { Vec3 p, d; };
    std::array<std::vector<TissueRay>, 8> layer_q;
    std::vector<ExitedRay> external_q;
    std::vector<physics::Coherency2> coh_pool;
    std::vector<ExactPosDir> exact_pool;
    std::vector<std::vector<Vec3>> slot_paths;
    std::array<BirthRecord, W> births;

    WavefrontRunner(const Model &model, Scene &w, const Band &b, bool pump_b, SubBatch &sub)
        : m(model), worker(w), band(&b), is_pump_band(pump_b), sb(sub) {
        for (size_t i = 0; i < m.layers.size(); i++)
            layer_q[i].reserve(W);
        external_q.reserve(W);
        coh_pool.reserve(W);
        if (!m.all_scattering) exact_pool.reserve(W);
    }

    void save_path_out(const char *type, double wl, const std::vector<Vec3> &pts) {
        if (pts.size() < 2 || pts.size() >= 256) return;
        PathOut po;
        po.type = type;
        po.wavelength = wl;
        po.xyz.reserve(pts.size() * 3);
        for (const auto &p : pts) {
            po.xyz.push_back(p.x); po.xyz.push_back(p.y); po.xyz.push_back(p.z);
        }
        sb.paths.push_back(std::move(po));
    }

    double trace_external(ExitedRay er, FiberBudget *fiber_out, Incidence *angles_out,
                          bool record_points, std::vector<Vec3> *pts,
                          bool is_fresh_launch, bool od_mode) {
        RamanRay &r = er.ray;
        if (is_fresh_launch) {
            ++sb.stats.histories;
            if (record_points && pts) {
                pts->clear();
                pts->push_back(r.position);
            }
            if (m.inside(m.local(r.position)))
                throw std::runtime_error("A launch point touches the sample. Leave an air gap.");
        }
        double detected = 0;
        int internalSteps = 0;

        while (r.flux > 0.0) {
            if (++er.bounces > m.scene.max_depth) { sb.stats.truncated++; break; }
            internalSteps = r.n > 1.0 ? internalSteps + 1 : 0;
            if (internalSteps > 64 && (internalSteps - 65) % 12 == 0) {
                if (er.rng.draw() < 0.5) { ++sb.stats.internalRoulette; break; }
                r.flux *= 2.0;
            }

            int face = -1, di = -1;
            Hit hit;
            double t = INF;
            bool hit_optic = false;
            if (m.fast.all_isolated_simple && m.fast.det_clear_of_solids && r.medium_id > 0 &&
                size_t(r.medium_id) < m.fast.vol_to_solid.size() && m.fast.vol_to_solid[size_t(r.medium_id)] >= 0) {
                // Ray is strictly inside an isolated simple solid: cannot hit tissue, detectors, or any other solid!
                hit = intersect_isolated_solid_fast(worker.spatial, m.scene.primitives, m.scene.solids,
                                                    m.fast, m.fast.vol_to_solid[size_t(r.medium_id)],
                                                    {r.position, r.direction, true});
                if (hit.hit) { t = hit.t; hit_optic = true; }
            } else {
                const double surface = m.entry(m.local(r.position), m.local_dir(r.direction), face);
                double det_t = surface;
                if (m.fast.single_detector == 0) {
                    const double dt = intersect_detector_fast(m.scene.detectors[0], m.fast.det_meta[0],
                                                              r.position, r.direction, det_t);
                    if (dt < det_t) { di = 0; det_t = dt; }
                } else {
                    for (size_t j = 0; j < m.scene.detectors.size(); j++) {
                        const double dt = intersect_detector_fast(m.scene.detectors[j], m.fast.det_meta[j],
                                                                  r.position, r.direction, det_t);
                        if (dt < det_t) { di = int(j); det_t = dt; }
                    }
                }
                t = det_t;
                if (!m.scene.primitives.empty()) {
                    hit = intersect_scene_fast(worker.spatial, m.scene.primitives, m.scene.solids,
                                               m.fast, {r.position, r.direction, true}, det_t);
                    if (hit.hit && hit.t < t) { t = hit.t; di = -1; hit_optic = true; }
                }
            }
            if (!std::isfinite(t)) break;

            if (sb.glassField && (r.medium_id > 0 || (hit_optic && hit.before > 0) || r.n != 1.0)) {
                int id = (hit_optic && hit.before > 0) ? hit.before
                         : (r.medium_id > 0)           ? r.medium_id
                                                       : worker.spatial.owner(m.scene.solids, r.position + r.direction * (0.5 * t));
                m.glass->deposit(*sb.glassField, id, r.position, r.direction, r.flux, r.k, r.wavelength, t);
            }
            if (r.k != 0.0) {
                double after = 0, loss = 0;
                require_physics(physics::attenuation(r.flux, r.k, r.wavelength, t, after, loss), "Probe absorption");
                r.flux = after;
            }
            r.position = {r.position.x + r.direction.x * t,
                          r.position.y + r.direction.y * t,
                          r.position.z + r.direction.z * t};
            if (record_points && pts && pts->size() < 256) pts->push_back(r.position);

            if (di >= 0) {
                const auto &det = m.scene.detectors[di];
                if (m.selected[di]) {
                    double accepted = r.flux;
                    if (det.fiber_na >= 0) {
                        if (r.k != 0.0) throw std::runtime_error("Fiber entrance requires a transparent ambient.");
                        const auto entry_p = optical_fiber::entrance(
                            r.direction, m.fast.det_meta[di].outward, r.n, det.fiber_core_index,
                            det.fiber_na, r.flux, r.coherency2);
                        accepted = entry_p.accepted;
                        if (fiber_out) fiber_out->record(entry_p);
                    }
                    detected += accepted;
                    if (angles_out) angles_out->record(er.incidence, accepted);
                }
                if (det.absorb) break;
            } else if (!hit_optic) {
                if (face < 0) { sb.stats.edges++; break; }
                if (std::abs(r.n - 1.0) > 1e-8 || r.k != 0.0)
                    throw std::runtime_error("Sample faces require air.");
                if (m.boundary(r, band->media[face].n, er.rng)) {
                    sb.stats.entered++;
                    const Vec3 lp = m.local(r.position);
                    const Vec3 ld = m.local_dir(r.direction);
                    TissueRay tr;
                    tr.px = float(lp.x); tr.py = float(lp.y);
                    tr.pz = float(face == 0 ? 0.0 : m.thickness);
                    tr.dx = float(ld.x); tr.dy = float(ld.y); tr.dz = float(ld.z);
                    tr.flux = od_mode ? 0.0 : r.flux;
                    tr.init_flux = r.flux;
                    tr.birth_sum = er.birth_sum;
                    tr.birth_x = float(er.birth_x); tr.birth_y = float(er.birth_y); tr.birth_z = float(er.birth_z);
                    tr.birth_layer = int8_t(er.birth_layer);
                    std::memcpy(tr.rs, er.rng.s, sizeof(tr.rs));
                    std::memcpy(tr.bs, er.birth.s, sizeof(tr.bs));
                    tr.li = int8_t(face);
                    tr.steps = er.steps;
                    tr.slot = int16_t(er.slot);
                    tr.splits = uint8_t(er.splits);
                    tr.bounces = int16_t(er.bounces);
                    tr.incidence = float(er.incidence);
                    tr.flags = er.capture ? 2u : 0u;
                    tr.coh_idx = int16_t(coh_pool.size());
                    coh_pool.push_back(r.coherency2);
                    if (!m.all_scattering)
                        exact_pool.push_back({{lp.x, lp.y, face == 0 ? 0.0 : m.thickness}, ld});
                    layer_q[face].push_back(tr);
                    return detected;
                }
            } else {
                if (angles_out && er.incidence < 0 &&
                    m.scene.primitives[hit.primitive].volume == m.comparisonObject) {
                    er.incidence = std::abs(vdot(r.direction, hit.geometric_normal));
                }
                const bool split = is_pump_band && er.splits < 4;
                RamanRay leak;
                if (m.optic(r, hit, *band, er.rng, split ? &leak : nullptr)) {
                    ++sb.stats.pumpSplits;
                    ++er.splits;
                    ExitedRay child = er;
                    child.ray = leak;
                    const uint64_t hstate = (uint64_t(er.rng.s[0]) << 32) | uint64_t(er.rng.s[1]);
                    child.rng = Xoshiro128::from_seed(hstate ^ UINT64_C(0xb0836aac62dc57c9));
                    child.capture = false;
                    external_q.push_back(child);
                }
            }
        }
        if (er.birth_layer >= 0 && er.slot >= 0) {
            births[er.slot].sum = er.birth_sum;
            births[er.slot].layer = er.birth_layer;
            births[er.slot].point = {er.birth_x, er.birth_y, er.birth_z};
        }
        sb.stats.steps += er.steps;
        return detected;
    }

    template <TissueMode Mode>
    inline void handle_layer_boundary(TissueRay &tr, double px, double py, double,
                                      double dx, double dy, double dz) {
        const Layer &layer = m.layers[tr.li];
        const double cur_n = band->media[tr.li].n;
        const int next = tr.li + (dz > 0.0 ? 1 : -1);
        const bool outside = next < 0 || next >= int(m.layers.size());
        const double bz = dz > 0.0 ? layer.end : layer.start;
        const double next_n = outside ? 1.0 : band->media[next].n;

        if (!outside && next_n == cur_n) {
            tr.px = float(px); tr.py = float(py); tr.pz = float(bz);
            tr.dx = float(dx); tr.dy = float(dy); tr.dz = float(dz);
            if (!m.all_scattering && tr.coh_idx >= 0 && size_t(tr.coh_idx) < exact_pool.size())
                exact_pool[size_t(tr.coh_idx)] = {{px, py, bz}, {dx, dy, dz}};
            tr.li = int8_t(next);
            layer_q[next].push_back(tr);
            return;
        }

        if (tr.depolarized()) {
            const float fdx = float(dx), fdy = float(dy), fdz = float(dz);
            const float inv_l = 1.0f / std::sqrt(fdx * fdx + fdy * fdy + fdz * fdz);
            const float ndx0 = fdx * inv_l, ndy0 = fdy * inv_l, ndz0 = fdz * inv_l;
            const float ci = std::min(1.0f, std::abs(ndz0));
            const float fn1 = float(cur_n), fn2 = float(next_n);
            const float eta = fn1 / fn2;
            const float sin2 = eta * eta * std::max(0.0f, 1.0f - ci * ci);
            bool reflected = true;
            float ct = 0.0f;
            Xoshiro128 rng;
            std::memcpy(rng.s, tr.rs, sizeof(rng.s));
            if (sin2 < 1.0f) {
                ct = std::sqrt(1.0f - sin2);
                const float n1ci = fn1 * ci, n2ct = fn2 * ct;
                const float n2ci = fn2 * ci, n1ct = fn1 * ct;
                const float rs = (n1ci - n2ct) / (n1ci + n2ct);
                const float rp = (n2ci - n1ct) / (n2ci + n1ct);
                reflected = (rng.draw_f() < 0.5f * (rs * rs + rp * rp));
            }
            std::memcpy(tr.rs, rng.s, sizeof(tr.rs));
            if (reflected) {
                tr.px = float(px); tr.py = float(py); tr.pz = float(bz);
                tr.dx = ndx0; tr.dy = ndy0; tr.dz = -ndz0;
                if (!m.all_scattering && tr.coh_idx >= 0 && size_t(tr.coh_idx) < exact_pool.size()) {
                    const Vec3 u = unit({dx, dy, -dz});
                    exact_pool[size_t(tr.coh_idx)] = {{px, py, bz}, u};
                }
                layer_q[tr.li].push_back(tr);
                return;
            }
            const float ndx = eta * ndx0, ndy = eta * ndy0, ndz = std::copysign(ct, ndz0);
            if (!outside) {
                tr.px = float(px); tr.py = float(py); tr.pz = float(bz);
                tr.dx = ndx; tr.dy = ndy; tr.dz = ndz;
                if (!m.all_scattering && tr.coh_idx >= 0 && size_t(tr.coh_idx) < exact_pool.size()) {
                    const double eta_d = cur_n / next_n;
                    const Vec3 u0 = unit({dx, dy, dz});
                    const double ct_d = std::sqrt(std::max(0.0, 1.0 - eta_d * eta_d * std::max(0.0, 1.0 - u0.z * u0.z)));
                    exact_pool[size_t(tr.coh_idx)] = {{px, py, bz}, {eta_d * u0.x, eta_d * u0.y, std::copysign(ct_d, u0.z)}};
                }
                tr.li = int8_t(next);
                layer_q[next].push_back(tr);
                return;
            }
            if constexpr (Mode == TissueMode::ForwardStokesOD)
                tr.flux = tr.init_flux * std::exp(-tr.flux);
            ExitedRay er;
            er.ray.position = m.world({px, py, bz});
            er.ray.direction = m.world_dir(unit({double(ndx), double(ndy), double(ndz)}));
            unpolarize(er.ray);
            er.ray.flux = tr.flux; er.ray.wavelength = band->wave->wavelength;
            er.ray.n = 1.0; er.ray.k = 0.0; er.ray.medium_id = 0;
            std::memcpy(er.rng.s, tr.rs, sizeof(er.rng.s));
            std::memcpy(er.birth.s, tr.bs, sizeof(er.birth.s));
            er.birth_sum = tr.birth_sum;
            er.birth_x = tr.birth_x; er.birth_y = tr.birth_y; er.birth_z = tr.birth_z;
            er.birth_layer = tr.birth_layer;
            er.steps = tr.steps; er.slot = tr.slot; er.splits = tr.splits;
            er.bounces = tr.bounces; er.incidence = tr.incidence; er.capture = tr.capture();
            external_q.push_back(er);
            return;
        }

        RamanRay rr;
        rr.position = m.world({px, py, bz});
        rr.direction = m.world_dir(unit({dx, dy, dz}));
        rr.coherency2 = (tr.coh_idx >= 0) ? coh_pool[size_t(tr.coh_idx)] : unpolarized_coherency2(rr.direction);
        rr.flux = (Mode == TissueMode::ForwardStokesOD) ? (tr.init_flux * std::exp(-tr.flux)) : tr.flux;
        rr.wavelength = band->wave->wavelength; rr.n = cur_n; rr.k = 0.0; rr.medium_id = 0;
        Xoshiro128 rng;
        std::memcpy(rng.s, tr.rs, sizeof(rng.s));
        const bool transmitted = m.boundary(rr, next_n, rng);
        std::memcpy(tr.rs, rng.s, sizeof(tr.rs));
        if (rr.flux <= 0.0) {
            if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap) {
                if (tr.birth_layer >= 0 && tr.slot >= 0) {
                    births[tr.slot].sum = tr.birth_sum; births[tr.slot].layer = tr.birth_layer;
                    births[tr.slot].point = {tr.birth_x, tr.birth_y, tr.birth_z};
                }
            }
            sb.stats.steps += tr.steps;
            return;
        }
        if (transmitted && outside) {
            ExitedRay er;
            er.ray = rr; er.rng = rng;
            std::memcpy(er.birth.s, tr.bs, sizeof(er.birth.s));
            er.birth_sum = tr.birth_sum;
            er.birth_x = tr.birth_x; er.birth_y = tr.birth_y; er.birth_z = tr.birth_z;
            er.birth_layer = tr.birth_layer;
            er.steps = tr.steps; er.slot = tr.slot; er.splits = tr.splits;
            er.bounces = tr.bounces; er.incidence = tr.incidence; er.capture = tr.capture();
            external_q.push_back(er);
            return;
        }
        const Vec3 ld = m.local_dir(rr.direction);
        tr.px = float(px); tr.py = float(py); tr.pz = float(bz);
        tr.dx = float(ld.x); tr.dy = float(ld.y); tr.dz = float(ld.z);
        if (tr.coh_idx >= 0) {
            coh_pool[size_t(tr.coh_idx)] = rr.coherency2;
            if (!m.all_scattering && size_t(tr.coh_idx) < exact_pool.size())
                exact_pool[size_t(tr.coh_idx)] = {{px, py, bz}, ld};
        }
        if constexpr (Mode != TissueMode::ForwardStokesOD) tr.flux = rr.flux;
        if (transmitted) tr.li = int8_t(next);
        layer_q[tr.li].push_back(tr);
    }

    template <TissueMode Mode>
    void drain_clear_layer(int li) {
        auto &q = layer_q[li];
        const Medium &med = band->media[li];
        const Layer &layer = m.layers[li];
        while (!q.empty()) {
            TissueRay tr = q.back(); q.pop_back();
            if (++tr.steps > step_limit)
                throw std::runtime_error("Tissue transport exceeded 100000 steps. Check slab size and scattering coefficients.");
            double px = tr.px, py = tr.py, pz = tr.pz;
            double dx = tr.dx, dy = tr.dy, dz = tr.dz;
            if (!m.all_scattering && tr.coh_idx >= 0 && size_t(tr.coh_idx) < exact_pool.size()) {
                const auto &ep = exact_pool[size_t(tr.coh_idx)];
                px = ep.p.x; py = ep.p.y; pz = ep.p.z;
                dx = ep.d.x; dy = ep.d.y; dz = ep.d.z;
            }
            const double tz = dz == 0.0 ? INF : std::max(0.0, ((dz > 0.0 ? layer.end : layer.start) - pz) / dz);
            const double tx = dx == 0.0 ? INF : std::max(0.0, (std::copysign(m.half, dx) - px) / dx);
            const double ty = dy == 0.0 ? INF : std::max(0.0, (std::copysign(m.half, dy) - py) / dy);
            const double lateral = std::min(tx, ty);
            const double t = std::min(tz, lateral);
            const double ex = px + dx * t, ey = py + dy * t, ez = pz + dz * t;

            if constexpr (Mode == TissueMode::ForwardStokesOD) {
                tr.flux += med.absorption * t;
                if (tr.capture() && slot_paths[tr.slot].size() < 256)
                    slot_paths[tr.slot].push_back(m.world({ex, ey, ez}));
                if (tr.flux > 13.815510557964274) {
                    Xoshiro128 rng; std::memcpy(rng.s, tr.rs, sizeof(rng.s));
                    if (rng.draw() >= 0.1) { sb.stats.steps += tr.steps; continue; }
                    std::memcpy(tr.rs, rng.s, sizeof(tr.rs));
                    tr.flux -= 2.302585092994046;
                }
            } else {
                const double integral = med.absorption > 0.0 ? tr.flux * t * phi1_neg_exact(med.absorption * t) : tr.flux * t;
                if (t > 0.0) {
                    if constexpr (Mode == TissueMode::AdjointDepositF32) {
                        int cx = m.ix(px), cy = m.ix(py), cz = m.iz(layer, pz);
                        m.deposit3d_tracked(sb.fgrid, li, {px, py, pz}, {dx, dy, dz}, t, tr.flux, med.absorption, integral, cx, cy, cz);
                    } else if constexpr (Mode == TissueMode::AdjointDepositF64) {
                        int cx = m.ix(px), cy = m.ix(py), cz = m.iz(layer, pz);
                        m.deposit3d_tracked(sb.grid, li, {px, py, pz}, {dx, dy, dz}, t, tr.flux, med.absorption, integral, cx, cy, cz);
                    } else {
                        sb.layerTrack[li] += integral;
                        if constexpr (Mode == TissueMode::ForwardPumpMap) {
                            int cx = m.ix(px), cz = m.iz(layer, pz);
                            m.deposit2d_xz(sb.grid, li, {px, py, pz}, {dx, dy, dz}, t, tr.flux, med.absorption, integral, cx, cz);
                        }
                        Xoshiro128 birth; std::memcpy(birth.s, tr.bs, sizeof(birth.s));
                        tr.birth_sum += integral;
                        if (birth.draw() * tr.birth_sum < integral) {
                            const double a = birth.draw();
                            const double dist = med.absorption > 0.0
                                ? -std::log1p(-a * std::min(1.0, integral * med.absorption / tr.flux)) / med.absorption
                                : a * t;
                            const double dcl = std::min(t, dist);
                            tr.birth_layer = int8_t(li);
                            tr.birth_x = float(px + dx * dcl); tr.birth_y = float(py + dy * dcl); tr.birth_z = float(pz + dz * dcl);
                            if (tr.capture()) { births[tr.slot].pumpPath = slot_paths[tr.slot]; births[tr.slot].hasPath = true; }
                        }
                        std::memcpy(tr.bs, birth.s, sizeof(tr.bs));
                    }
                }
                tr.flux -= med.absorption * integral;
                if (tr.capture() && slot_paths[tr.slot].size() < 256)
                    slot_paths[tr.slot].push_back(m.world({ex, ey, ez}));
                if (tr.flux < tr.init_flux * 1e-6) {
                    Xoshiro128 rng; std::memcpy(rng.s, tr.rs, sizeof(rng.s));
                    if (tr.flux <= 0.0 || rng.draw() >= 0.1) {
                        if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap) {
                            if (tr.birth_layer >= 0 && tr.slot >= 0) {
                                births[tr.slot].sum = tr.birth_sum; births[tr.slot].layer = tr.birth_layer;
                                births[tr.slot].point = {tr.birth_x, tr.birth_y, tr.birth_z};
                            }
                        }
                        sb.stats.steps += tr.steps;
                        continue;
                    }
                    std::memcpy(tr.rs, rng.s, sizeof(rng.s));
                    tr.flux *= 10.0;
                }
            }
            if (t == lateral) {
                sb.stats.edges++;
                if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap) {
                    if (tr.birth_layer >= 0 && tr.slot >= 0) {
                        births[tr.slot].sum = tr.birth_sum; births[tr.slot].layer = tr.birth_layer;
                        births[tr.slot].point = {tr.birth_x, tr.birth_y, tr.birth_z};
                    }
                }
                sb.stats.steps += tr.steps;
                continue;
            }
            handle_layer_boundary<Mode>(tr, ex, ey, ez, dx, dy, dz);
        }
    }

    // Fast scalar loop for optically thin layers (thickness * muS < 1.5, e.g. Epithelium)
    // where >50% of steps cross a layer boundary, avoiding 4-wide NEON spill/reload thrash!
    template <TissueMode Mode>
    void drain_thin_scattering_layer(int li) {
#if OWB_RAMAN_NEON
#pragma clang fp contract(fast)
#endif
        auto &q = layer_q[li];
        if (q.empty())
            return;
        const Medium &med = band->media[li];
        const Layer &layer = m.layers[li];
        const float f_half = m.f_half;
        const float f_zstart = layer.f_start, f_zend = layer.f_end;
        const float f_inv_muS = med.f_inv_scattering;
        const float f_muA = med.f_absorption;
        const double muA = med.absorption;
        const bool has_abs = (muA > 0.0);
        const bool isotropic = (med.g < 1e-8);
        const int nx = m.nx, stride_z = nx * nx;
        const int z_first = layer.first, z_end = layer.first + layer.count;
        const float *__restrict__ fxE = m.f_xEdges.data();

        while (!q.empty()) {
            TissueRay tr = q.back();
            q.pop_back();
            Xoshiro128 rng; std::memcpy(rng.s, tr.rs, sizeof(rng.s));
            Xoshiro128 brng;
            if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap)
                std::memcpy(brng.s, tr.bs, sizeof(brng.s));
            float px = tr.px, py = tr.py, pz = tr.pz;
            float dx = tr.dx, dy = tr.dy, dz = tr.dz;
            float od = float(tr.flux);
            double fl = tr.flux;
            const double fl_lim = tr.init_flux * 1e-6;
            double bsum = tr.birth_sum;
            int cx = 0, cy = 0, cz = 0, vidx = 0;
            float xLo = 0, xHi = 0, yLo = 0, yHi = 0, zLo = 0, zHi = 0;
            auto set_vb = [&]() {
                if constexpr (Mode == TissueMode::AdjointDepositF32 || Mode == TissueMode::AdjointDepositF64) {
                    vidx = cz * stride_z + cy * nx + cx;
                    xLo = fxE[cx]; xHi = fxE[cx + 1];
                    yLo = fxE[cy]; yHi = fxE[cy + 1];
                    zLo = f_zstart + float(cz - z_first) * layer.f_dz;
                    zHi = zLo + layer.f_dz;
                } else if constexpr (Mode == TissueMode::ForwardPumpMap) {
                    vidx = cz * nx + cx;
                    xLo = fxE[cx]; xHi = fxE[cx + 1];
                    zLo = f_zstart + float(cz - z_first) * layer.f_dz;
                    zHi = zLo + layer.f_dz;
                }
            };
            if constexpr (Mode == TissueMode::AdjointDepositF32 || Mode == TissueMode::AdjointDepositF64) {
                cx = m.ix(px); cy = m.ix(py); cz = m.iz(layer, pz); set_vb();
            } else if constexpr (Mode == TissueMode::ForwardPumpMap) {
                cx = m.ix(px); cz = m.iz(layer, pz); set_vb();
            }

            for (;;) {
                if (++tr.steps > step_limit)
                    throw std::runtime_error("Tissue transport exceeded 100000 steps. Check slab size and scattering coefficients.");
                if ((tr.steps & 255) == 0 && m.cancel.load(std::memory_order_relaxed))
                    throw std::runtime_error("CANCELLED");

#if OWB_RAMAN_NEON
                const float free_d = fast_neg_logf_scalar(rng.draw_f()) * f_inv_muS;
#else
                const float free_d = -std::log(rng.draw_f()) * f_inv_muS;
#endif
                float ex = px + dx * free_d;
                float ey = py + dy * free_d;
                float ez = pz + dz * free_d;
                const bool interior = (ex > -f_half && ex < f_half && ey > -f_half && ey < f_half &&
                                       ez > f_zstart && ez < f_zend);

                double t = double(free_d);
                bool hit_lateral = false;
                if (!interior) {
                    t = INF;
                    if (dz != 0.0f) {
                        const float tz_f = ((dz > 0.0f ? f_zend : f_zstart) - pz) / dz;
                        if (tz_f >= 0.0f) {
                            const float zx = px + dx * tz_f, zy = py + dy * tz_f;
                            if (__builtin_expect(std::abs(zx) < f_half && std::abs(zy) < f_half, 1))
                                t = double(tz_f);
                        }
                    }
                    if (!std::isfinite(t)) {
                        const double tz = dz == 0.0f ? INF : std::max(0.0, ((dz > 0.0f ? layer.end : layer.start) - double(pz)) / double(dz));
                        const double tx = dx == 0.0f ? INF : std::max(0.0, (std::copysign(m.half, double(dx)) - double(px)) / double(dx));
                        const double ty = dy == 0.0f ? INF : std::max(0.0, (std::copysign(m.half, double(dy)) - double(py)) / double(dy));
                        const double lat = std::min(tx, ty);
                        t = std::min(tz, lat);
                        hit_lateral = (t == lat);
                    }
                    ex = float(double(px) + double(dx) * t);
                    ey = float(double(py) + double(dy) * t);
                    ez = float(hit_lateral ? (double(pz) + double(dz) * t) : (dz > 0.0f ? layer.end : layer.start));
                }

                if constexpr (Mode == TissueMode::ForwardStokesOD) {
                    od += f_muA * float(t);
                    if (__builtin_expect(tr.capture(), 0) && slot_paths[tr.slot].size() < 256) {
                        const double cap_z = (!interior && !hit_lateral) ? (dz > 0.0f ? layer.end : layer.start) : double(ez);
                        slot_paths[tr.slot].push_back(m.world({double(px) + double(dx) * t, double(py) + double(dy) * t, cap_z}));
                    }
                    if (__builtin_expect(od > 13.815510557964274f, 0)) {
                        if (rng.draw_f() >= 0.1f) { sb.stats.steps += tr.steps; break; }
                        od -= 2.302585092994046f;
                    }
                } else {
                    const double integral = has_abs
                        ? fl * t * double(fast_phi1_neg_f32(float(muA * t)))
                        : fl * t;
                    if (t > 0.0) {
                        if constexpr (Mode == TissueMode::AdjointDepositF32) {
                            const float u = rng.draw_f();
                            const float tf = float(t);
                            const float x_a = f_muA * tf;
                            float frac = u - 0.5f * x_a * u * (1.0f - u);
                            if (__builtin_expect(x_a > 0.15f, 0))
                                frac = float(-std::log1p(-double(u) * (-std::expm1(-double(x_a)))) / double(x_a));
                            const float ts = tf * frac;
                            const int vx = m.ix_fast(px + dx * ts);
                            const int vy = m.ix_fast(py + dy * ts);
                            const int vz = m.iz_f32(layer, pz + dz * ts);
                            sb.fgrid[vz * stride_z + vy * nx + vx] += float(integral);
                        } else if constexpr (Mode == TissueMode::AdjointDepositF64) {
                            if (__builtin_expect(ex >= xLo && ex <= xHi && ey >= yLo && ey <= yHi && ez >= zLo && ez <= zHi, 1)) {
                                sb.grid[vidx] += integral;
                            } else {
                                m.deposit3d_tracked(sb.grid, li, {px, py, pz}, {dx, dy, dz}, t, fl, muA, integral, cx, cy, cz);
                                set_vb();
                            }
                        } else {
                            sb.layerTrack[li] += integral;
                            if constexpr (Mode == TissueMode::ForwardPumpMap) {
                                const int vx = m.ix_f32(0.5f * (px + ex));
                                const int vz = m.iz_f32(layer, 0.5f * (pz + ez));
                                sb.grid[vz * nx + vx] += integral;
                            }
                            bsum += integral;
                            if (__builtin_expect(double(brng.draw_f()) * bsum < integral, 0)) {
                                const double a = brng.draw();
                                const double dist = has_abs
                                    ? -std::log1p(-a * std::min(1.0, integral * muA / fl)) / muA
                                    : a * t;
                                const double dcl = std::min(t, dist);
                                tr.birth_layer = int8_t(li);
                                tr.birth_x = float(double(px) + double(dx) * dcl);
                                tr.birth_y = float(double(py) + double(dy) * dcl);
                                tr.birth_z = float(double(pz) + double(dz) * dcl);
                                if (__builtin_expect(tr.capture(), 0)) {
                                    births[tr.slot].pumpPath = slot_paths[tr.slot];
                                    births[tr.slot].hasPath = true;
                                }
                            }
                        }
                    }
                    fl -= muA * integral;
                    if (__builtin_expect(tr.capture(), 0) && slot_paths[tr.slot].size() < 256) {
                        const double cap_z = (!interior && !hit_lateral) ? (dz > 0.0f ? layer.end : layer.start) : double(ez);
                        slot_paths[tr.slot].push_back(m.world({double(px) + double(dx) * t, double(py) + double(dy) * t, cap_z}));
                    }
                    if (__builtin_expect(fl < fl_lim, 0)) {
                        if (fl <= 0.0 || rng.draw_f() >= 0.1f) {
                            if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap) {
                                if (tr.birth_layer >= 0 && tr.slot >= 0) {
                                    births[tr.slot].sum = bsum; births[tr.slot].layer = tr.birth_layer;
                                    births[tr.slot].point = {tr.birth_x, tr.birth_y, tr.birth_z};
                                }
                            }
                            sb.stats.steps += tr.steps;
                            break;
                        }
                        fl *= 10.0;
                    }
                }

                if (interior) {
                    px = ex; py = ey; pz = ez;
#if OWB_RAMAN_NEON
                    scatter_f32_scalar(rng, isotropic, med.f_one_minus_g, med.f_2g, med.f_one_minus_g2, dx, dy, dz);
#else
                    const Vec3 nd = isotropic
                        ? rng.sphere()
                        : rng.scatter({dx, dy, dz}, med.g, med.one_minus_g2, med.inv_2g);
                    dx = float(nd.x); dy = float(nd.y); dz = float(nd.z);
#endif
                    tr.set_depolarized(true);
                    continue;
                }
                if (hit_lateral) {
                    sb.stats.edges++;
                    if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap) {
                        if (tr.birth_layer >= 0 && tr.slot >= 0) {
                            births[tr.slot].sum = bsum; births[tr.slot].layer = tr.birth_layer;
                            births[tr.slot].point = {tr.birth_x, tr.birth_y, tr.birth_z};
                        }
                    }
                    sb.stats.steps += tr.steps;
                    break;
                }
                tr.flux = (Mode == TissueMode::ForwardStokesOD) ? double(od) : fl;
                tr.birth_sum = bsum;
                std::memcpy(tr.rs, rng.s, sizeof(tr.rs));
                if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap)
                    std::memcpy(tr.bs, brng.s, sizeof(tr.bs));
                handle_layer_boundary<Mode>(tr, double(ex), double(ey), double(ez), double(dx), double(dy), double(dz));
                break;
            }
        }
    }

#if OWB_RAMAN_NEON
    // Isolated zero-spill 16-step NEON burst kernel!
    // Keeps register allocation 100% clean (12-16 live NEON regs, 0 spills, 0 mov.16b shuffles!).
    // Returns: 0 = completed 16 interior steps, 1 = boundary hit (state rolled back to pre-step), 2 = roulette, 3 = birth hit
    struct BurstState {
        float px[4], py[4], pz[4];
        float dx[4], dy[4], dz[4];
        uint32_t ctr[4], inc[4];
        uint32_t bctr[4], binc[4];
        uint32_t inact[4];
        float fl[4], fllim[4], bsum[4];
        float track;
        int n_done;
        uint32_t hit_mask[4];
        uint32_t bhit_mask[4];
        float hit_a[4], hit_fr[4], hit_int[4], hit_fl[4];
        float bpx[4], bpy[4], bpz[4], bdx[4], bdy[4], bdz[4];
        // Pre-step snapshot for ONLY the 1+ boundary lane(s) when reason == 1!
        float sv_px[4], sv_py[4], sv_pz[4], sv_dx[4], sv_dy[4], sv_dz[4], sv_fl[4], sv_bsum[4];
        uint32_t sv_ctr[4], sv_bctr[4];
    };

    template <TissueMode Mode, bool Isotropic, bool LowAbs>
    __attribute__((noinline))
    int run_neon4_burst(BurstState &st, int li, const Medium &med, const Layer &layer, int max_steps = 64) const {
#pragma clang fp contract(fast)
        float32x4_t v_px = vld1q_f32(st.px), v_py = vld1q_f32(st.py), v_pz = vld1q_f32(st.pz);
        float32x4_t v_dx = vld1q_f32(st.dx), v_dy = vld1q_f32(st.dy), v_dz = vld1q_f32(st.dz);
        NeonRng4 rng{vld1q_u32(st.ctr), vld1q_u32(st.inc)};
        NeonRng4 brng{vld1q_u32(st.bctr), vld1q_u32(st.binc)};
        const uint32x4_t v_inact = vld1q_u32(st.inact);
        float32x4_t v_fl = vld1q_f32(st.fl);
        const float32x4_t v_fllim = vld1q_f32(st.fllim);
        float32x4_t v_bsum = vld1q_f32(st.bsum);
        float32x4_t v_track = vdupq_n_f32(0.0f);

        const float gpar_a[4] = {med.f_one_minus_g, med.f_2g, med.f_one_minus_g2, med.f_inv_scattering};
        const float box_a[4]  = {-m.f_half, m.f_half, layer.f_start, layer.f_end};
        const float32x4_t v_gpar = vld1q_f32(gpar_a);
        const float32x4_t v_box = vld1q_f32(box_a);
        const float f_muA = med.f_absorption;
        const bool has_abs = (med.absorption > 0.0);
        const float32x4_t v_muA = vdupq_n_f32(f_muA);
        const float32x4_t v_od_lim = vdupq_n_f32(13.815510557964274f);

        const int nx = m.nx, stride_z = nx * nx;
        const bool nx32 = (nx == 32);
        const int z_first = layer.first;
        float *__restrict__ fg = sb.fgrid;
        double *__restrict__ dg = sb.grid;
        const float gr0_a[4] = {m.f_inner_half, m.f_uniform_scale, m.f_x0, m.f_4B};
        const float gr1_a[4] = {m.f_A2, m.f_A, m.f_outer_div_2B, m.f_outer};
        const float32x4_t v_gr0 = vld1q_f32(gr0_a);
        const float32x4_t v_gr1 = vld1q_f32(gr1_a);
        const float32x4_t v_hi_base = vdupq_n_f32(m.f_hi_base);
        const float32x4_t v_inv_dz = vdupq_n_f32(layer.f_inv_dz);
        const int32x4_t v_zero_i = vdupq_n_s32(0);
        const int32x4_t v_max_x = vdupq_n_s32(nx - 1);
        const int32x4_t v_max_zc = vdupq_n_s32(layer.count - 1);
        const int32x4_t v_zfirst = vdupq_n_s32(z_first);

        auto ix_neon = [&](float32x4_t vr) -> int32x4_t {
            const float32x4_t ar = vabsq_f32(vr);
            const float32x4_t lin = vmulq_laneq_f32(vaddq_f32(vr, vdupq_laneq_f32(v_gr0, 0)), v_gr0, 1);
            const float32x4_t x0v = vdupq_laneq_f32(v_gr0, 2);
            const float32x4_t y = vmaxq_f32(vsubq_f32(ar, x0v), vdupq_n_f32(0.0f));
            const float32x4_t disc = vfmaq_laneq_f32(vdupq_laneq_f32(v_gr1, 0), y, v_gr0, 3);
            const float32x4_t oe = vmulq_laneq_f32(vsubq_f32(vsqrtq_f32(disc), vdupq_laneq_f32(v_gr1, 1)), v_gr1, 2);
            const float32x4_t out_i = vbslq_f32(
                vcgeq_f32(vr, vdupq_n_f32(0.0f)),
                vaddq_f32(v_hi_base, oe),
                vsubq_f32(vdupq_laneq_f32(v_gr1, 3), oe));
            const float32x4_t idx_f = vbslq_f32(vcgtq_f32(ar, x0v), out_i, lin);
            return vminq_s32(vmaxq_s32(vcvtq_s32_f32(idx_f), v_zero_i), v_max_x);
        };

        int reason = 0;
        int done = 0;
        for (int b = 0; b < max_steps; ++b) {
            const uint32x4_t pre_ctr = rng.ctr;
            float32x4_t v_u_fr, v_u_g, v_u_phi;
            rng.draw3(v_u_fr, v_u_g, v_u_phi);
            const float32x4_t v_fr = vmulq_laneq_f32(fast_neg_logf_neon(v_u_fr), v_gpar, 3);
            const float32x4_t v_ex = vfmaq_f32(v_px, v_dx, v_fr);
            const float32x4_t v_ey = vfmaq_f32(v_py, v_dy, v_fr);
            const float32x4_t v_ez = vfmaq_f32(v_pz, v_dz, v_fr);

            const float32x4_t v_nhalf = vdupq_laneq_f32(v_box, 0);
            const float32x4_t v_half  = vdupq_laneq_f32(v_box, 1);
            const float32x4_t v_z0    = vdupq_laneq_f32(v_box, 2);
            const float32x4_t v_z1    = vdupq_laneq_f32(v_box, 3);
            uint32x4_t v_in = vandq_u32(
                vandq_u32(vcgtq_f32(v_ex, v_nhalf), vcltq_f32(v_ex, v_half)),
                vandq_u32(vcgtq_f32(v_ey, v_nhalf), vcltq_f32(v_ey, v_half)));
            v_in = vorrq_u32(vandq_u32(v_in, vandq_u32(vcgtq_f32(v_ez, v_z0), vcltq_f32(v_ez, v_z1))), v_inact);
            const bool all_in = (vminvq_u32(v_in) != 0u);
            if (__builtin_expect(!all_in, 0)) {
                // Save pre-step state for boundary lane(s), but KEEP NEON execution for the other 3 interior lanes!
                vst1q_u32(st.hit_mask, v_in);
                vst1q_f32(st.sv_px, v_px); vst1q_f32(st.sv_py, v_py); vst1q_f32(st.sv_pz, v_pz);
                vst1q_f32(st.sv_dx, v_dx); vst1q_f32(st.sv_dy, v_dy); vst1q_f32(st.sv_dz, v_dz);
                vst1q_f32(st.sv_fl, v_fl);
                vst1q_u32(st.sv_ctr, vaddq_u32(pre_ctr, rng.inc));
                if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap) {
                    vst1q_f32(st.sv_bsum, v_bsum);
                    vst1q_u32(st.sv_bctr, brng.ctr);
                }
            }

            if constexpr (Mode == TissueMode::ForwardStokesOD) {
                v_fl = vbslq_f32(v_inact, vdupq_n_f32(0.0f), vfmaq_f32(v_fl, v_muA, v_fr));
            } else if constexpr (Mode == TissueMode::AdjointDepositF32) {
                const float32x4_t v_x = vmulq_f32(v_muA, v_fr);
                float32x4_t v_int;
                if constexpr (LowAbs) {
                    // Zero-call degree-2 phi1(-x) = 1 - x/2 + x^2/6 (<1e-7 err for x < 0.05!)
                    const float32x4_t v_phi = vfmaq_f32(vdupq_n_f32(1.0f), v_x, vfmaq_n_f32(vdupq_n_f32(-0.5f), v_x, 0.16666667f));
                    v_int = vmulq_f32(vmulq_f32(v_fl, v_fr), v_phi);
                    v_fl = vfmsq_f32(v_fl, v_muA, v_int);
                } else {
                    if (has_abs) {
                        v_int = vmulq_f32(vmulq_f32(v_fl, v_fr), fast_phi1_neg_neon(v_x));
                        v_fl = vfmsq_f32(v_fl, v_muA, v_int);
                    } else {
                        v_int = vmulq_f32(v_fl, v_fr);
                    }
                }

                float32x4_t v_frac = has_abs
                    ? vfmsq_f32(v_u_phi, vmulq_n_f32(vmulq_f32(v_x, v_u_phi), 0.5f), vsubq_f32(vdupq_n_f32(1.0f), v_u_phi))
                    : v_u_phi;
                if constexpr (!LowAbs) {
                    if (__builtin_expect(has_abs && vmaxvq_f32(v_x) > 0.15f, 0)) {
                        alignas(16) float xa[4], ua[4], fa[4];
                        vst1q_f32(xa, v_x); vst1q_f32(ua, v_u_phi); vst1q_f32(fa, v_frac);
                        for (int l = 0; l < 4; l++)
                            if (xa[l] > 0.15f)
                                fa[l] = float(-std::log1p(-double(ua[l]) * (-std::expm1(-double(xa[l])))) / double(xa[l]));
                        v_frac = vld1q_f32(fa);
                    }
                }
                const float32x4_t v_ts = vmulq_f32(v_fr, v_frac);
                const float32x4_t v_rx = vfmaq_f32(v_px, v_dx, v_ts);
                const float32x4_t v_ry = vfmaq_f32(v_py, v_dy, v_ts);
                const float32x4_t v_rz = vfmaq_f32(v_pz, v_dz, v_ts);

                // 100% branchless, zero-LUT, bit-exact non-uniform 3D grid index in NEON!
                const int32x4_t v_ix = ix_neon(v_rx);
                const int32x4_t v_iy = ix_neon(v_ry);
                const int32x4_t v_bz = vaddq_s32(v_zfirst, vminq_s32(vmaxq_s32(vcvtq_s32_f32(vmulq_f32(vsubq_f32(v_rz, v_z0), v_inv_dz)), v_zero_i), v_max_zc));
                const float32x4_t v_iv = all_in
                    ? v_int
                    : vreinterpretq_f32_u32(vandq_u32(vreinterpretq_u32_f32(v_int), v_in));
                alignas(16) int32_t idx[4];
                alignas(16) float iv[4];
                if (nx32) {
                    const int32x4_t v_idx = vorrq_s32(vorrq_s32(vshlq_n_s32(v_bz, 10), vshlq_n_s32(v_iy, 5)), v_ix);
                    vst1q_s32(idx, v_idx);
                } else {
                    const int32x4_t v_idx = vmlaq_n_s32(vmlaq_n_s32(v_ix, v_iy, nx), v_bz, stride_z);
                    vst1q_s32(idx, v_idx);
                }
                vst1q_f32(iv, v_iv);
                fg[idx[0]] += iv[0];
                fg[idx[1]] += iv[1];
                fg[idx[2]] += iv[2];
                fg[idx[3]] += iv[3];
            } else if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap) {
                const float32x4_t v_fl_pre = v_fl;
                const float32x4_t v_x = vmulq_f32(v_muA, v_fr);
                float32x4_t v_int_raw;
                if constexpr (LowAbs) {
                    const float32x4_t v_phi = vfmaq_f32(vdupq_n_f32(1.0f), v_x, vfmaq_n_f32(vdupq_n_f32(-0.5f), v_x, 0.16666667f));
                    v_int_raw = vmulq_f32(vmulq_f32(v_fl, v_fr), v_phi);
                } else {
                    if (has_abs)
                        v_int_raw = vmulq_f32(vmulq_f32(v_fl, v_fr), fast_phi1_neg_neon(v_x));
                    else
                        v_int_raw = vmulq_f32(v_fl, v_fr);
                }
                const float32x4_t v_int = all_in
                    ? v_int_raw
                    : vreinterpretq_f32_u32(vandq_u32(vreinterpretq_u32_f32(v_int_raw), vbicq_u32(v_in, v_inact)));
                if constexpr (LowAbs) v_fl = vfmsq_f32(v_fl, v_muA, v_int);
                else if (has_abs) v_fl = vfmsq_f32(v_fl, v_muA, v_int);
                v_track = vaddq_f32(v_track, v_int);
                v_bsum = vaddq_f32(v_bsum, v_int);

                if constexpr (Mode == TissueMode::ForwardPumpMap) {
                    const float32x4_t v_mx = vmulq_n_f32(vaddq_f32(v_px, v_ex), 0.5f);
                    const float32x4_t v_mz = vmulq_n_f32(vaddq_f32(v_pz, v_ez), 0.5f);
                    const int32x4_t v_ix = ix_neon(v_mx);
                    const int32x4_t v_bz = vaddq_s32(v_zfirst, vminq_s32(vmaxq_s32(vcvtq_s32_f32(vmulq_f32(vsubq_f32(v_mz, v_z0), v_inv_dz)), v_zero_i), v_max_zc));
                    const int32x4_t v_idx = vmlaq_n_s32(v_ix, v_bz, nx);
                    alignas(16) int32_t idx[4];
                    alignas(16) float iv[4];
                    vst1q_s32(idx, v_idx); vst1q_f32(iv, v_int);
                    for (int l = 0; l < 4; l++)
                        dg[idx[l]] += double(iv[l]);
                }

                const uint32x4_t v_hit = vcltq_f32(vmulq_f32(brng.draw_f(), v_bsum), v_int);
                if (__builtin_expect(vmaxvq_u32(v_hit) != 0u, 0)) {
                    // Defer scalar log1p/div to caller so this hot loop has ZERO external calls & ZERO spills!
                    const float32x4_t v_a = brng.draw_f();
                    vst1q_u32(st.bhit_mask, v_hit);
                    vst1q_f32(st.hit_a, v_a); vst1q_f32(st.hit_fr, v_fr);
                    vst1q_f32(st.hit_int, v_int); vst1q_f32(st.hit_fl, v_fl_pre);
                    vst1q_f32(st.bpx, v_px); vst1q_f32(st.bpy, v_py); vst1q_f32(st.bpz, v_pz);
                    vst1q_f32(st.bdx, v_dx); vst1q_f32(st.bdy, v_dy); vst1q_f32(st.bdz, v_dz);
                    v_px = v_ex; v_py = v_ey; v_pz = v_ez;
                    scatter_neon4_u<Isotropic>(v_u_g, v_u_phi, v_gpar, v_dx, v_dy, v_dz);
                    ++done;
                    vst1q_f32(st.px, v_px); vst1q_f32(st.py, v_py); vst1q_f32(st.pz, v_pz);
                    vst1q_f32(st.dx, v_dx); vst1q_f32(st.dy, v_dy); vst1q_f32(st.dz, v_dz);
                    vst1q_u32(st.ctr, rng.ctr);
                    vst1q_f32(st.fl, v_fl);
                    vst1q_f32(st.bsum, v_bsum);
                    vst1q_u32(st.bctr, brng.ctr);
                    st.track = vaddvq_f32(v_track);
                    st.n_done = done;
                    return all_in ? 3 : 5;
                }
            }

            v_px = v_ex; v_py = v_ey; v_pz = v_ez;
            scatter_neon4_u<Isotropic>(v_u_g, v_u_phi, v_gpar, v_dx, v_dy, v_dz);
            ++done;

            if (__builtin_expect(!all_in, 0)) {
                reason = 1;
                break;
            }
            // Renormalize & check roulette ONLY once per 16 steps (zero per-step roulette vmaxvq stall!)
            if (__builtin_expect((b & 15) == 15, 0)) {
                const float32x4_t l2 = vfmaq_f32(vfmaq_f32(vmulq_f32(v_dx, v_dx), v_dy, v_dy), v_dz, v_dz);
                float32x4_t il = vrsqrteq_f32(l2);
                il = vmulq_f32(il, vrsqrtsq_f32(vmulq_f32(l2, il), il));
                v_dx = vmulq_f32(v_dx, il);
                v_dy = vmulq_f32(v_dy, il);
                v_dz = vmulq_f32(v_dz, il);
                if constexpr (Mode == TissueMode::ForwardStokesOD) {
                    if (__builtin_expect(vmaxvq_u32(vcgtq_f32(v_fl, v_od_lim)) != 0u, 0)) { reason = 2; break; }
                } else if (has_abs) {
                    if (__builtin_expect(vmaxvq_u32(vcltq_f32(v_fl, v_fllim)) != 0u, 0)) { reason = 2; break; }
                }
            }
        }

        vst1q_f32(st.px, v_px); vst1q_f32(st.py, v_py); vst1q_f32(st.pz, v_pz);
        vst1q_f32(st.dx, v_dx); vst1q_f32(st.dy, v_dy); vst1q_f32(st.dz, v_dz);
        vst1q_u32(st.ctr, rng.ctr);
        vst1q_f32(st.fl, v_fl);
        if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap) {
            vst1q_f32(st.bsum, v_bsum);
            vst1q_u32(st.bctr, brng.ctr);
            st.track = vaddvq_f32(v_track);
        }
        st.n_done = done;
        return reason;
    }
#endif

    // Strictly register-resident 4-wide NEON v5 tissue kernel!
    template <TissueMode Mode>
    void drain_scattering_layer(int li) {
        auto &q = layer_q[li];
        if (q.empty())
            return;
        const Medium &med = band->media[li];
        const Layer &layer = m.layers[li];
        if ((layer.end - layer.start) * med.scattering < 1.5) {
            drain_thin_scattering_layer<Mode>(li);
            return;
        }

#if OWB_RAMAN_NEON
        if constexpr (Mode == TissueMode::AdjointDepositF64) {
            // Clear/mixed-slab float64 path: delegate cleanly to thin scalar exact DDA loop.
            drain_thin_scattering_layer<Mode>(li);
            return;
        } else {
            constexpr int L = 4;
            TissueRay lane_meta[L];
            uint32_t active_mask = 0u;
            uint32_t depol_mask = 0u;
            uint32_t a_steps[L] = {};
            double d_init[L] = {};
            bool any_capture = false;
            alignas(16) BurstState st{};

            const int nx = m.nx, stride_z = nx * nx;
            const bool isotropic = (med.g < 1e-8);
            const double muA = med.absorption;
            const float f_muA = med.f_absorption;
            const bool has_abs = (muA > 0.0);
            const bool low_abs = has_abs && (f_muA * med.f_inv_scattering <= 0.02f);

            auto load_lane = [&](int l) {
                const uint32_t bit = 1u << l;
                if (q.empty()) {
                    active_mask &= ~bit;
                    depol_mask &= ~bit;
                    st.inact[l] = 0xffffffffu;
                    st.px[l] = 0.0f; st.py[l] = 0.0f; st.pz[l] = 0.5f * (layer.f_start + layer.f_end);
                    st.dx[l] = 0.0f; st.dy[l] = 0.0f; st.dz[l] = 1.0f;
                    st.ctr[l] = 1u; st.inc[l] = 0x9e3779b9u;
                    st.bctr[l] = 5u; st.binc[l] = 0x9e3779bbu;
                    a_steps[l] = 0u;
                    st.fl[l] = 0.0f;
                    st.fllim[l] = -1.0f;
                    st.bsum[l] = 1.0f;
                    d_init[l] = 1.0;
                    return false;
                }
                lane_meta[l] = q.back();
                q.pop_back();
                const auto &tr = lane_meta[l];
                active_mask |= bit;
                st.inact[l] = 0u;
                if (tr.depolarized()) depol_mask |= bit; else depol_mask &= ~bit;
                st.px[l] = tr.px; st.py[l] = tr.py; st.pz[l] = tr.pz;
                st.dx[l] = tr.dx; st.dy[l] = tr.dy; st.dz[l] = tr.dz;
                st.ctr[l] = tr.rs[0]; st.inc[l] = tr.rs[1];
                a_steps[l] = uint32_t(tr.steps);
                st.fl[l] = float(tr.flux);
                st.fllim[l] = float(tr.init_flux * 1e-6);
                d_init[l] = tr.init_flux;
                if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap) {
                    st.bsum[l] = float(tr.birth_sum);
                    st.bctr[l] = tr.bs[0]; st.binc[l] = tr.bs[1];
                }
                if (tr.capture()) any_capture = true;
                return true;
            };

            auto refresh_capture = [&]() {
                any_capture = false;
                for (int l = 0; l < L; l++)
                    if ((active_mask & (1u << l)) && lane_meta[l].capture())
                        any_capture = true;
            };

            for (int l = 0; l < L; l++)
                load_lane(l);

            uint32_t bursts = 0;
            while (active_mask != 0u) {
                if (__builtin_expect((++bursts & 15u) == 0u, 0)) {
                    if (m.cancel.load(std::memory_order_relaxed))
                        throw std::runtime_error("CANCELLED");
                }

                // Fast zero-spill 64-step NEON burst (or 1-step exact NEON replay when capturing a single visualization path)!
                const int burst_steps = __builtin_expect(!any_capture, 1) ? 64 : 1;
                int reason = 0;
                if (low_abs) {
                    reason = isotropic
                        ? run_neon4_burst<Mode, true, true>(st, li, med, layer, burst_steps)
                        : run_neon4_burst<Mode, false, true>(st, li, med, layer, burst_steps);
                } else {
                    reason = isotropic
                        ? run_neon4_burst<Mode, true, false>(st, li, med, layer, burst_steps)
                        : run_neon4_burst<Mode, false, false>(st, li, med, layer, burst_steps);
                }
                if (st.n_done > 0) {
                    if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap)
                        sb.layerTrack[li] += double(st.track);
                    const bool has_bnd = (reason == 1 || reason == 5);
                    for (int l = 0; l < L; l++) {
                        const uint32_t bit = 1u << l;
                        if ((active_mask & bit) == 0u) continue;
                        const uint32_t lane_steps = uint32_t(st.n_done) - uint32_t(has_bnd && st.hit_mask[l] == 0u);
                        a_steps[l] += lane_steps;
                        if (lane_steps > 0u) depol_mask |= bit;
                        if (a_steps[l] > uint32_t(step_limit))
                            throw std::runtime_error("Tissue transport exceeded 100000 steps. Check slab size and scattering coefficients.");
                    }
                }
                if (reason == 3 || reason == 5) {
                    for (int l = 0; l < L; l++) {
                        if ((active_mask & (1u << l)) && st.bhit_mask[l] != 0u) {
                            const double t = double(st.hit_fr[l]);
                            const double a = double(st.hit_a[l]);
                            const double dist = has_abs
                                ? -std::log1p(-a * std::min(1.0, double(st.hit_int[l]) * muA / double(st.hit_fl[l]))) / muA
                                : a * t;
                            const double dcl = std::min(t, dist);
                            lane_meta[l].birth_layer = int8_t(li);
                            lane_meta[l].birth_x = float(double(st.bpx[l]) + double(st.bdx[l]) * dcl);
                            lane_meta[l].birth_y = float(double(st.bpy[l]) + double(st.bdy[l]) * dcl);
                            lane_meta[l].birth_z = float(double(st.bpz[l]) + double(st.bdz[l]) * dcl);
                            if (__builtin_expect(any_capture && lane_meta[l].capture(), 0)) {
                                births[lane_meta[l].slot].pumpPath = slot_paths[lane_meta[l].slot];
                                births[lane_meta[l].slot].hasPath = true;
                            }
                        }
                    }
                }
                if (__builtin_expect(any_capture, 0) && st.n_done > 0) {
                    const bool has_bnd = (reason == 1 || reason == 5);
                    for (int l = 0; l < L; l++) {
                        if ((active_mask & (1u << l)) && lane_meta[l].capture() && !(has_bnd && st.hit_mask[l] == 0u)) {
                            if (slot_paths[lane_meta[l].slot].size() < 256)
                                slot_paths[lane_meta[l].slot].push_back(m.world({st.px[l], st.py[l], st.pz[l]}));
                        }
                    }
                }
                if (reason == 0 || reason == 3)
                    continue;
                if (reason == 5)
                    reason = 1; // also handle boundary lane(s)!

                if (reason == 1) {
                    // Handle ONLY the boundary-hitting lane(s) (the 3 interior lanes ALREADY finished their NEON step!).
                    for (int l = 0; l < L; l++) {
                        const uint32_t bit = 1u << l;
                        if ((active_mask & bit) == 0u || st.hit_mask[l] != 0u) continue;
                        if (++a_steps[l] > uint32_t(step_limit))
                            throw std::runtime_error("Tissue transport exceeded 100000 steps. Check slab size and scattering coefficients.");
                        Xoshiro128 srng{{st.sv_ctr[l], st.inc[l]}};
                        Xoshiro128 sbrng{{st.sv_bctr[l], st.binc[l]}};
                        const float opx = st.sv_px[l], opy = st.sv_py[l], opz = st.sv_pz[l];
                        const float odx = st.sv_dx[l], ody = st.sv_dy[l], odz = st.sv_dz[l];
                        double t = INF;
                        bool hit_lateral = false;
                        if (odz != 0.0f) {
                            const float tz_f = ((odz > 0.0f ? layer.f_end : layer.f_start) - opz) / odz;
                            if (tz_f >= 0.0f) {
                                const float zx = opx + odx * tz_f, zy = opy + ody * tz_f;
                                if (__builtin_expect(std::abs(zx) < m.f_half && std::abs(zy) < m.f_half, 1))
                                    t = double(tz_f);
                            }
                        }
                        if (!std::isfinite(t)) {
                            const double tz = odz == 0.0f ? INF : std::max(0.0, ((odz > 0.0f ? layer.end : layer.start) - double(opz)) / double(odz));
                            const double tx = odx == 0.0f ? INF : std::max(0.0, (std::copysign(m.half, double(odx)) - double(opx)) / double(odx));
                            const double ty = ody == 0.0f ? INF : std::max(0.0, (std::copysign(m.half, double(ody)) - double(opy)) / double(ody));
                            const double lateral = std::min(tx, ty);
                            t = std::min(tz, lateral);
                            hit_lateral = (t == lateral);
                        }
                        const double ex = double(opx) + double(odx) * t;
                        const double ey = double(opy) + double(ody) * t;
                        const double ez = hit_lateral ? (double(opz) + double(odz) * t) : (odz > 0.0f ? layer.end : layer.start);

                        bool died = false;
                        double cur_fl = double(st.sv_fl[l]);
                        double cur_bsum = double(st.sv_bsum[l]);
                        if constexpr (Mode == TissueMode::ForwardStokesOD) {
                            cur_fl += muA * t;
                            if (__builtin_expect(any_capture && lane_meta[l].capture(), 0) && slot_paths[lane_meta[l].slot].size() < 256)
                                slot_paths[lane_meta[l].slot].push_back(m.world({ex, ey, ez}));
                            if (cur_fl > 13.815510557964274) {
                                if (srng.draw_f() >= 0.1f) died = true;
                                else cur_fl -= 2.302585092994046;
                            }
                        } else {
                            const double integral = has_abs ? cur_fl * t * double(fast_phi1_neg_f32(float(muA * t))) : cur_fl * t;
                            if (t > 0.0) {
                                if constexpr (Mode == TissueMode::AdjointDepositF32) {
                                    const float u = srng.draw_f();
                                    const float tf = float(t);
                                    const float x_a = f_muA * tf;
                                    float frac = u - 0.5f * x_a * u * (1.0f - u);
                                    if (__builtin_expect(x_a > 0.15f, 0))
                                        frac = float(-std::log1p(-double(u) * (-std::expm1(-double(x_a)))) / double(x_a));
                                    const float ts = tf * frac;
                                    const int vx = m.ix_fast(opx + odx * ts);
                                    const int vy = m.ix_fast(opy + ody * ts);
                                    const int vz = m.iz_f32(layer, opz + odz * ts);
                                    sb.fgrid[vz * stride_z + vy * nx + vx] += float(integral);
                                } else {
                                    sb.layerTrack[li] += integral;
                                    if constexpr (Mode == TissueMode::ForwardPumpMap) {
                                        const int vx = m.ix_fast(0.5f * float(double(opx) + ex));
                                        const int vz = m.iz_f32(layer, 0.5f * float(double(opz) + ez));
                                        sb.grid[vz * nx + vx] += integral;
                                    }
                                    cur_bsum += integral;
                                    if (double(sbrng.draw_f()) * cur_bsum < integral) {
                                        const double a = sbrng.draw();
                                        const double dist = has_abs
                                            ? -std::log1p(-a * std::min(1.0, integral * muA / cur_fl)) / muA
                                            : a * t;
                                        const double dcl = std::min(t, dist);
                                        lane_meta[l].birth_layer = int8_t(li);
                                        lane_meta[l].birth_x = float(double(opx) + double(odx) * dcl);
                                        lane_meta[l].birth_y = float(double(opy) + double(ody) * dcl);
                                        lane_meta[l].birth_z = float(double(opz) + double(odz) * dcl);
                                        if (__builtin_expect(any_capture && lane_meta[l].capture(), 0)) {
                                            births[lane_meta[l].slot].pumpPath = slot_paths[lane_meta[l].slot];
                                            births[lane_meta[l].slot].hasPath = true;
                                        }
                                    }
                                }
                            }
                            cur_fl -= muA * integral;
                            if (__builtin_expect(any_capture && lane_meta[l].capture(), 0) && slot_paths[lane_meta[l].slot].size() < 256)
                                slot_paths[lane_meta[l].slot].push_back(m.world({ex, ey, ez}));
                            if (cur_fl < d_init[l] * 1e-6) {
                                if (cur_fl <= 0.0 || srng.draw_f() >= 0.1f) died = true;
                                else cur_fl *= 10.0;
                            }
                        }

                        if (died || hit_lateral) {
                            if (!died && hit_lateral) sb.stats.edges++;
                            if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap) {
                                if (lane_meta[l].birth_layer >= 0 && lane_meta[l].slot >= 0) {
                                    births[lane_meta[l].slot].sum = cur_bsum;
                                    births[lane_meta[l].slot].layer = lane_meta[l].birth_layer;
                                    births[lane_meta[l].slot].point = {lane_meta[l].birth_x, lane_meta[l].birth_y, lane_meta[l].birth_z};
                                }
                            }
                            sb.stats.steps += a_steps[l];
                            load_lane(l);
                        } else {
                            TissueRay tr = lane_meta[l];
                            tr.set_depolarized((depol_mask & bit) != 0u);
                            tr.steps = int(a_steps[l]);
                            tr.flux = cur_fl;
                            tr.birth_sum = cur_bsum;
                            std::memcpy(tr.rs, srng.s, sizeof(tr.rs));
                            if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap)
                                std::memcpy(tr.bs, sbrng.s, sizeof(tr.bs));
                            handle_layer_boundary<Mode>(tr, ex, ey, ez, double(odx), double(ody), double(odz));
                            load_lane(l);
                        }
                    }
                    refresh_capture();
                } else if (reason == 6) {
                    // Capture path scalar step (rare: <0.5% of rays when paths:true).
                    for (int l = 0; l < L; l++) {
                        const uint32_t bit = 1u << l;
                        if ((active_mask & bit) == 0u) continue;
                        if (++a_steps[l] > uint32_t(step_limit))
                            throw std::runtime_error("Tissue transport exceeded 100000 steps. Check slab size and scattering coefficients.");

                        Xoshiro128 srng{{st.ctr[l], st.inc[l]}};
                        Xoshiro128 sbrng{{st.bctr[l], st.binc[l]}};
                        const float opx = st.px[l], opy = st.py[l], opz = st.pz[l];
                        const float odx = st.dx[l], ody = st.dy[l], odz = st.dz[l];
                        const float free_d = fast_neg_logf_scalar(srng.draw_f()) * med.f_inv_scattering;
                        float ex = opx + odx * free_d, ey = opy + ody * free_d, ez = opz + odz * free_d;
                        const bool interior = (ex > -m.f_half && ex < m.f_half && ey > -m.f_half && ey < m.f_half &&
                                               ez > layer.f_start && ez < layer.f_end);

                        double t = double(free_d);
                        bool hit_lateral = false;
                        if (!interior) {
                            t = INF;
                            if (odz != 0.0f) {
                                const float tz_f = ((odz > 0.0f ? layer.f_end : layer.f_start) - opz) / odz;
                                if (tz_f >= 0.0f) {
                                    const float zx = opx + odx * tz_f, zy = opy + ody * tz_f;
                                    if (__builtin_expect(std::abs(zx) < m.f_half && std::abs(zy) < m.f_half, 1))
                                        t = double(tz_f);
                                }
                            }
                            if (!std::isfinite(t)) {
                                const double tz = odz == 0.0f ? INF : std::max(0.0, ((odz > 0.0f ? layer.end : layer.start) - double(opz)) / double(odz));
                                const double tx = odx == 0.0f ? INF : std::max(0.0, (std::copysign(m.half, double(odx)) - double(opx)) / double(odx));
                                const double ty = ody == 0.0f ? INF : std::max(0.0, (std::copysign(m.half, double(ody)) - double(opy)) / double(ody));
                                const double lateral = std::min(tx, ty);
                                t = std::min(tz, lateral);
                                hit_lateral = (t == lateral);
                            }
                            ex = float(double(opx) + double(odx) * t);
                            ey = float(double(opy) + double(ody) * t);
                            ez = float(double(opz) + double(odz) * t);
                        }

                        bool died = false;
                        double cur_fl = double(st.fl[l]);
                        double cur_bsum = double(st.bsum[l]);
                        if constexpr (Mode == TissueMode::ForwardStokesOD) {
                            cur_fl += muA * t;
                            if (__builtin_expect(lane_meta[l].capture(), 0) && slot_paths[lane_meta[l].slot].size() < 256)
                                slot_paths[lane_meta[l].slot].push_back(m.world({ex, ey, ez}));
                            if (cur_fl > 13.815510557964274) {
                                if (srng.draw_f() >= 0.1f) died = true;
                                else cur_fl -= 2.302585092994046;
                            }
                        } else {
                            const double integral = has_abs ? cur_fl * t * double(fast_phi1_neg_f32(float(muA * t))) : cur_fl * t;
                            if (t > 0.0) {
                                if constexpr (Mode == TissueMode::AdjointDepositF32) {
                                    const float u = srng.draw_f();
                                    const float tf = float(t);
                                    const float x_a = f_muA * tf;
                                    float frac = u - 0.5f * x_a * u * (1.0f - u);
                                    if (__builtin_expect(x_a > 0.15f, 0))
                                        frac = float(-std::log1p(-double(u) * (-std::expm1(-double(x_a)))) / double(x_a));
                                    const float ts = tf * frac;
                                    const int vx = m.ix_f32(opx + odx * ts);
                                    const int vy = m.ix_f32(opy + ody * ts);
                                    const int vz = m.iz_f32(layer, opz + odz * ts);
                                    sb.fgrid[vz * stride_z + vy * nx + vx] += float(integral);
                                } else {
                                    sb.layerTrack[li] += integral;
                                    if constexpr (Mode == TissueMode::ForwardPumpMap) {
                                        const int vx = m.ix_f32(0.5f * (opx + ex));
                                        const int vz = m.iz_f32(layer, 0.5f * (opz + ez));
                                        sb.grid[vz * nx + vx] += integral;
                                    }
                                    cur_bsum += integral;
                                    if (double(sbrng.draw_f()) * cur_bsum < integral) {
                                        const double a = sbrng.draw();
                                        const double dist = has_abs
                                            ? -std::log1p(-a * std::min(1.0, integral * muA / cur_fl)) / muA
                                            : a * t;
                                        const double dcl = std::min(t, dist);
                                        lane_meta[l].birth_layer = int8_t(li);
                                        lane_meta[l].birth_x = float(double(opx) + double(odx) * dcl);
                                        lane_meta[l].birth_y = float(double(opy) + double(ody) * dcl);
                                        lane_meta[l].birth_z = float(double(opz) + double(odz) * dcl);
                                        if (__builtin_expect(lane_meta[l].capture(), 0)) {
                                            births[lane_meta[l].slot].pumpPath = slot_paths[lane_meta[l].slot];
                                            births[lane_meta[l].slot].hasPath = true;
                                        }
                                    }
                                }
                            }
                            cur_fl -= muA * integral;
                            if (__builtin_expect(lane_meta[l].capture(), 0) && slot_paths[lane_meta[l].slot].size() < 256)
                                slot_paths[lane_meta[l].slot].push_back(m.world({ex, ey, ez}));
                            if (cur_fl < d_init[l] * 1e-6) {
                                if (cur_fl <= 0.0 || srng.draw_f() >= 0.1f) died = true;
                                else cur_fl *= 10.0;
                            }
                        }

                        if (died || hit_lateral) {
                            if (!died && hit_lateral) sb.stats.edges++;
                            if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap) {
                                if (lane_meta[l].birth_layer >= 0 && lane_meta[l].slot >= 0) {
                                    births[lane_meta[l].slot].sum = cur_bsum;
                                    births[lane_meta[l].slot].layer = lane_meta[l].birth_layer;
                                    births[lane_meta[l].slot].point = {lane_meta[l].birth_x, lane_meta[l].birth_y, lane_meta[l].birth_z};
                                }
                            }
                            sb.stats.steps += a_steps[l];
                            load_lane(l);
                        } else if (interior) {
                            float ndx = odx, ndy = ody, ndz = odz;
                            scatter_f32_scalar(srng, isotropic, med.f_one_minus_g, med.f_2g, med.f_one_minus_g2, ndx, ndy, ndz);
                            st.px[l] = ex; st.py[l] = ey; st.pz[l] = ez;
                            st.dx[l] = ndx; st.dy[l] = ndy; st.dz[l] = ndz;
                            st.ctr[l] = srng.s[0];
                            st.fl[l] = float(cur_fl);
                            st.bsum[l] = float(cur_bsum);
                            st.bctr[l] = sbrng.s[0];
                            depol_mask |= bit;
                        } else {
                            TissueRay tr = lane_meta[l];
                            tr.set_depolarized((depol_mask & bit) != 0u);
                            tr.steps = int(a_steps[l]);
                            tr.flux = cur_fl;
                            tr.birth_sum = cur_bsum;
                            std::memcpy(tr.rs, srng.s, sizeof(tr.rs));
                            if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap)
                                std::memcpy(tr.bs, sbrng.s, sizeof(tr.bs));
                            handle_layer_boundary<Mode>(tr, double(ex), double(ey), double(ez), double(odx), double(ody), double(odz));
                            load_lane(l);
                        }
                    }
                    refresh_capture();
                } else if (reason == 2) {
                    // Roulette triggered in burst!
                    for (int l = 0; l < L; l++) {
                        if ((active_mask & (1u << l)) == 0u) continue;
                        const bool trigger = (Mode == TissueMode::ForwardStokesOD)
                                                 ? (st.fl[l] > 13.815510557964274f)
                                                 : (st.fl[l] < st.fllim[l]);
                        if (!trigger) continue;
                        Xoshiro128 srng{{st.ctr[l], st.inc[l]}};
                        bool die = false;
                        if constexpr (Mode == TissueMode::ForwardStokesOD) {
                            die = (srng.draw_f() >= 0.1f);
                            if (!die) st.fl[l] -= 2.302585092994046f;
                        } else {
                            die = (st.fl[l] <= 0.0f || srng.draw_f() >= 0.1f);
                            if (!die) st.fl[l] *= 10.0f;
                        }
                        st.ctr[l] = srng.s[0];
                        if (die) {
                            if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap) {
                                if (lane_meta[l].birth_layer >= 0 && lane_meta[l].slot >= 0) {
                                    births[lane_meta[l].slot].sum = double(st.bsum[l]);
                                    births[lane_meta[l].slot].layer = lane_meta[l].birth_layer;
                                    births[lane_meta[l].slot].point = {lane_meta[l].birth_x, lane_meta[l].birth_y, lane_meta[l].birth_z};
                                }
                            }
                            sb.stats.steps += a_steps[l];
                            load_lane(l);
                        }
                    }
                    refresh_capture();
                }
            }
        }
#else
        while (!q.empty()) {
            TissueRay tr = q.back(); q.pop_back();
            Xoshiro128 rng; std::memcpy(rng.s, tr.rs, sizeof(rng.s));
            Xoshiro128 brng; std::memcpy(brng.s, tr.bs, sizeof(brng.s));
            double px = tr.px, py = tr.py, pz = tr.pz;
            double dx = tr.dx, dy = tr.dy, dz = tr.dz;
            int cx = 0, cy = 0, cz = 0;
            if constexpr (Mode == TissueMode::AdjointDepositF32 || Mode == TissueMode::AdjointDepositF64) {
                cx = m.ix(px); cy = m.ix(py); cz = m.iz(layer, pz);
            } else if constexpr (Mode == TissueMode::ForwardPumpMap) {
                cx = m.ix(px); cz = m.iz(layer, pz);
            }
            for (;;) {
                if ((++tr.steps & 255) == 0) {
                    if (m.cancel.load(std::memory_order_relaxed)) throw std::runtime_error("CANCELLED");
                    if (tr.steps > step_limit)
                        throw std::runtime_error("Tissue transport exceeded 100000 steps. Check slab size and scattering coefficients.");
                }
                const double free_d = -std::log(rng.draw()) * med.inv_scattering;
                const double tz = dz == 0.0 ? INF : std::max(0.0, ((dz > 0.0 ? layer.end : layer.start) - pz) / dz);
                const double tx = dx == 0.0 ? INF : std::max(0.0, (std::copysign(m.half, dx) - px) / dx);
                const double ty = dy == 0.0 ? INF : std::max(0.0, (std::copysign(m.half, dy) - py) / dy);
                const double lateral = std::min(tx, ty);
                const double t = std::min({tz, lateral, free_d});
                const double ex = px + dx * t, ey = py + dy * t, ez = pz + dz * t;
                if constexpr (Mode == TissueMode::ForwardStokesOD) {
                    tr.flux += med.absorption * t;
                    if (tr.capture() && slot_paths[tr.slot].size() < 256) slot_paths[tr.slot].push_back(m.world({ex, ey, ez}));
                    if (tr.flux > 13.815510557964274) {
                        if (rng.draw() >= 0.1) { sb.stats.steps += tr.steps; break; }
                        tr.flux -= 2.302585092994046;
                    }
                } else {
                    const double integral = med.absorption > 0.0 ? tr.flux * t * phi1_neg_exact(med.absorption * t) : tr.flux * t;
                    if (t > 0.0) {
                        if constexpr (Mode == TissueMode::AdjointDepositF32)
                            m.deposit3d_tracked(sb.fgrid, li, {px, py, pz}, {dx, dy, dz}, t, tr.flux, med.absorption, integral, cx, cy, cz);
                        else if constexpr (Mode == TissueMode::AdjointDepositF64)
                            m.deposit3d_tracked(sb.grid, li, {px, py, pz}, {dx, dy, dz}, t, tr.flux, med.absorption, integral, cx, cy, cz);
                        else {
                            sb.layerTrack[li] += integral;
                            if constexpr (Mode == TissueMode::ForwardPumpMap)
                                m.deposit2d_xz(sb.grid, li, {px, py, pz}, {dx, dy, dz}, t, tr.flux, med.absorption, integral, cx, cz);
                            tr.birth_sum += integral;
                            if (brng.draw() * tr.birth_sum < integral) {
                                const double a = brng.draw();
                                const double dist = med.absorption > 0.0
                                    ? -std::log1p(-a * std::min(1.0, integral * med.absorption / tr.flux)) / med.absorption
                                    : a * t;
                                const double dcl = std::min(t, dist);
                                tr.birth_layer = int8_t(li);
                                tr.birth_x = float(px + dx * dcl); tr.birth_y = float(py + dy * dcl); tr.birth_z = float(pz + dz * dcl);
                                if (tr.capture()) { births[tr.slot].pumpPath = slot_paths[tr.slot]; births[tr.slot].hasPath = true; }
                            }
                        }
                    }
                    tr.flux -= med.absorption * integral;
                    if (tr.capture() && slot_paths[tr.slot].size() < 256) slot_paths[tr.slot].push_back(m.world({ex, ey, ez}));
                    if (tr.flux < tr.init_flux * 1e-6) {
                        if (tr.flux <= 0.0 || rng.draw() >= 0.1) {
                            if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap) {
                                if (tr.birth_layer >= 0 && tr.slot >= 0) {
                                    births[tr.slot].sum = tr.birth_sum; births[tr.slot].layer = tr.birth_layer;
                                    births[tr.slot].point = {tr.birth_x, tr.birth_y, tr.birth_z};
                                }
                            }
                            sb.stats.steps += tr.steps;
                            break;
                        }
                        tr.flux *= 10.0;
                    }
                }
                if (t == lateral) {
                    sb.stats.edges++;
                    if constexpr (Mode == TissueMode::ForwardPumpNoMap || Mode == TissueMode::ForwardPumpMap) {
                        if (tr.birth_layer >= 0 && tr.slot >= 0) {
                            births[tr.slot].sum = tr.birth_sum; births[tr.slot].layer = tr.birth_layer;
                            births[tr.slot].point = {tr.birth_x, tr.birth_y, tr.birth_z};
                        }
                    }
                    sb.stats.steps += tr.steps;
                    break;
                }
                if (t == free_d) {
                    px = ex; py = ey; pz = ez;
                    Vec3 nd = rng.scatter({dx, dy, dz}, med.g, med.one_minus_g2, med.inv_2g);
                    dx = nd.x; dy = nd.y; dz = nd.z;
                    tr.set_depolarized(true);
                    continue;
                }
                std::memcpy(tr.rs, rng.s, sizeof(tr.rs));
                std::memcpy(tr.bs, brng.s, sizeof(tr.bs));
                handle_layer_boundary<Mode>(tr, ex, ey, ez, dx, dy, dz);
                break;
            }
        }
#endif
    }

    template <TissueMode Mode>
    double pump_queues(FiberBudget *fiber_out, Incidence *angles_out, double *per_slot_det) {
        double total_det = 0;
        const int n_layers = int(m.layers.size());
        for (;;) {
            bool any_layer = true;
            while (any_layer) {
                any_layer = false;
                for (int li = 0; li < n_layers; li++) {
                    if (!layer_q[li].empty()) {
                        any_layer = true;
                        if (band->media[li].scattering > 0.0)
                            drain_scattering_layer<Mode>(li);
                        else
                            drain_clear_layer<Mode>(li);
                    }
                }
            }
            if (external_q.empty())
                break;
            std::vector<ExitedRay> cur;
            cur.swap(external_q);
            for (auto &er : cur) {
                std::vector<Vec3> *pts = (er.capture && er.slot >= 0) ? &slot_paths[er.slot] : nullptr;
                const double det = trace_external(er, fiber_out, angles_out, pts != nullptr, pts,
                                                  false, Mode == TissueMode::ForwardStokesOD);
                total_det += det;
                if (per_slot_det && er.slot >= 0)
                    per_slot_det[er.slot] += det;
            }
        }
        return total_det;
    }
};

// ============================================================================
// Multi-threaded Sub-Batch Solver
// ============================================================================
struct Solver {
    const Model &m;
    RamanScratch *scratch;
    int count, peaks, sub_per_batch;
    bool adjoint, use_f32_grid;
    std::vector<Batch> blocks;
    Grid sensitivity, signal, excitation;
    uint64_t seed, seed_mix;

    Solver(const Model &model, bool reverse, RamanScratch *sc, size_t max_threads)
        : m(model), scratch(sc), count(m.pump.count),
          peaks(int(m.layers.front().strength.size())),
          // Optimal sub-batching: S=1 on 1 thread (zero scratch grid overhead);
          // on multi-thread, S=2..4 for Adjoint (avoids DRAM bloat!) and S=8 for Forward (tiny scalars!).
          // Wait: remember 1T vs 4T must be BIT-IDENTICAL (`raman.test.mjs:122-128`)!
          // So `sub_per_batch` MUST depend ONLY on `(adjoint, count)`, NOT on `max_threads`!
          sub_per_batch(reverse ? (count >= 65536 ? 4 : (count >= 4096 ? 2 : 1))
                                : (count >= 2048 ? 4 : 1)),
          adjoint(reverse),
          use_f32_grid(reverse && model.all_scattering),
          blocks(batches),
          sensitivity(m.maps ? m.nx * m.nz : 0),
          signal(m.maps ? m.nx * m.nz : 0),
          excitation(m.maps ? m.nx * m.nz : 0),
          seed(physics::splitmix64(m.pump.seed ^ (reverse ? UINT64_C(0x29889f25) : UINT64_C(0x358ffab5)))),
          seed_mix(physics::splitmix64(seed)) {
        (void)max_threads;
        for (auto &b : blocks) {
            b.generated.assign(peaks, 0.0);
            b.detected.assign(peaks, 0.0);
            if (!adjoint && m.hasFiber) b.fiber.resize(peaks);
            b.depthSignal.assign(m.nz, 0.0);
            if (!adjoint && m.maps) b.originMap.assign(size_t(m.nx) * m.nz, 0.0);
            if (m.comparisonObject) {
                b.laserIncidence = std::make_unique<Incidence>();
                if (!adjoint) b.stokesIncidence = std::make_unique<Incidence>();
            }
        }
    }

    std::vector<Grid> local_bp, local_br, local_bgp, local_bgr;
    std::vector<FGrid> local_bfp, local_bfr;
    std::deque<Grid> local_sg, local_sgg;
    std::deque<FGrid> local_sfg;

    void ensure_grids(std::vector<Grid> *&bp, std::vector<Grid> *&br,
                      std::vector<FGrid> *&bfp, std::vector<FGrid> *&bfr,
                      std::vector<Grid> *&bgp, std::vector<Grid> *&bgr,
                      std::deque<Grid> *&sg, std::deque<FGrid> *&sfg, std::deque<Grid> *&sgg,
                      size_t pool_slots) {
        bp = scratch ? &scratch->block_pump : &local_bp;
        br = scratch ? &scratch->block_rev : &local_br;
        bfp = scratch ? &scratch->block_fpump : &local_bfp;
        bfr = scratch ? &scratch->block_frev : &local_bfr;
        bgp = scratch ? &scratch->block_gpump : &local_bgp;
        bgr = scratch ? &scratch->block_grev : &local_bgr;
        sg = scratch ? &scratch->sub_grids : &local_sg;
        sfg = scratch ? &scratch->sub_fgrids : &local_sfg;
        sgg = scratch ? &scratch->sub_ggrids : &local_sgg;

        const size_t cell_sz = adjoint ? size_t(m.cells) : (m.maps ? size_t(m.nx) * m.nz : 0);
        const size_t glass_sz = adjoint ? m.glass->inverseVolume.size() : 0;

        auto prep_vec = [](auto &vec, size_t n, size_t sz) {
            if (sz == 0) return;
            if (vec.size() < n) vec.resize(n);
            for (size_t i = 0; i < n; i++)
                if (vec[i].size() != sz) vec[i].resize(sz);
        };
        auto prep_deq = [](auto &deq, size_t n, size_t sz) {
            if (sz == 0) return;
            while (deq.size() < n) deq.emplace_back(sz, 0);
            for (size_t i = 0; i < deq.size(); i++)
                if (deq[i].size() != sz) deq[i].resize(sz);
        };
        if (cell_sz > 0) {
            if (use_f32_grid) {
                prep_vec(*bfp, batches, cell_sz);
                prep_vec(*bfr, batches, cell_sz);
                if (sub_per_batch > 1) prep_deq(*sfg, pool_slots, cell_sz);
            } else {
                prep_vec(*bp, batches, cell_sz);
                if (adjoint) prep_vec(*br, batches, cell_sz);
                if (sub_per_batch > 1) prep_deq(*sg, pool_slots, cell_sz);
            }
        }
        if (glass_sz > 0) {
            prep_vec(*bgp, batches, glass_sz);
            prep_vec(*bgr, batches, glass_sz);
            if (sub_per_batch > 1) prep_deq(*sgg, pool_slots, glass_sz);
        }
    }

    void run_pump_subbatch(Scene &worker, SubBatch &sb, int j, int s, bool capture_wanted) {
        const int stride = batches * sub_per_batch;
        const int start_i = j + batches * s;
        if (m.comparisonObject) {
            sb.laserIncidence = std::make_unique<Incidence>();
            if (!adjoint) sb.stokesIncidence = std::make_unique<Incidence>();
        }
        if (!adjoint) {
            sb.layerTrack.assign(m.layers.size(), 0.0);
            sb.generated.assign(peaks, 0.0);
            sb.detected.assign(peaks, 0.0);
            sb.depthSignal.assign(m.nz, 0.0);
            if (m.hasFiber) sb.fiber.resize(peaks);
            if (m.maps) sb.originMap.assign(size_t(m.nx) * m.nz, 0.0);
        }

        WavefrontRunner runner(m, worker, m.bands[0], true, sb);
        WavefrontRunner srunner(m, worker, m.bands[peaks > 0 ? 1 : 0], false, sb);
        int64_t cap_pump_id = -1;
        std::array<std::pair<uint32_t, int>, 4> win_cands{};
        int n_win_cands = 0;

        for (int base = start_i; base < count; base += stride * WavefrontRunner::W) {
            if (m.cancel.load(std::memory_order_relaxed)) throw std::runtime_error("CANCELLED");
            int w_cnt = 0;
            uint32_t hist_ids[WavefrontRunner::W];
            for (int w = 0; w < WavefrontRunner::W; w++) {
                const int i = base + w * stride;
                if (i >= count) break;
                hist_ids[w_cnt++] = uint32_t(i);
            }
            if (w_cnt == 0) break;

            runner.coh_pool.clear();
            runner.exact_pool.clear();
            for (int w = 0; w < w_cnt; w++) {
                runner.births[w].sum = 0;
                runner.births[w].layer = -1;
                runner.births[w].hasPath = false;
            }

            for (int w = 0; w < w_cnt; w++) {
                const uint32_t i = hist_ids[w];
                ExitedRay er;
                er.ray = m.generate_pump_fast(seed, seed_mix, i);
                er.rng = Xoshiro128::from_seed(seed + uint64_t(i));
                er.birth = Xoshiro128::from_seed(seed + uint64_t(i) + UINT64_C(0x3eadc6446));
                er.birth_sum = 0; er.birth_layer = -1;
                er.steps = 0; er.slot = w; er.splits = 0; er.bounces = 0; er.incidence = -1;
                er.capture = false;
                const uint64_t ent_before = sb.stats.entered;
                sb.elastic += runner.trace_external(er, nullptr, sb.laserIncidence.get(),
                                                    false, nullptr, true, false);
                if (capture_wanted && adjoint && cap_pump_id < 0 && sb.stats.entered > ent_before)
                    cap_pump_id = int64_t(i);
            }

            if (adjoint) {
                if (use_f32_grid)
                    sb.elastic += runner.pump_queues<TissueMode::AdjointDepositF32>(nullptr, sb.laserIncidence.get(), nullptr);
                else
                    sb.elastic += runner.pump_queues<TissueMode::AdjointDepositF64>(nullptr, sb.laserIncidence.get(), nullptr);
            } else {
                if (m.maps)
                    sb.elastic += runner.pump_queues<TissueMode::ForwardPumpMap>(nullptr, sb.laserIncidence.get(), nullptr);
                else
                    sb.elastic += runner.pump_queues<TissueMode::ForwardPumpNoMap>(nullptr, sb.laserIncidence.get(), nullptr);

                for (int k = 0; k < peaks; k++) {
                    const Band &sband = m.bands[k + 1];
                    srunner.band = &sband;
                    srunner.coh_pool.clear();
                    srunner.exact_pool.clear();
                    double slot_det[WavefrontRunner::W] = {};
                    int active_slots[WavefrontRunner::W];
                    int n_active = 0;
                    for (int w = 0; w < w_cnt; w++) {
                        const auto &br = runner.births[w];
                        if (br.layer < 0) continue;
                        const double init_flux = br.sum * m.layers[br.layer].strength[k];
                        if (init_flux == 0.0) continue;
                        Xoshiro128 srng = Xoshiro128::from_seed(
                            seed + uint64_t(hist_ids[w]) + (uint64_t(k + 1) << 36) + UINT64_C(0x51a7c3d9));
                        const Vec3 dir_l = m.local_dir(srng.sphere());
                        TissueRay tr{};
                        tr.px = float(br.point.x); tr.py = float(br.point.y); tr.pz = float(br.point.z);
                        tr.dx = float(dir_l.x); tr.dy = float(dir_l.y); tr.dz = float(dir_l.z);
                        tr.flux = 0.0;
                        tr.init_flux = init_flux;
                        tr.birth_layer = -1;
                        std::memcpy(tr.rs, srng.s, sizeof(tr.rs));
                        tr.li = int8_t(br.layer); tr.steps = 0; tr.slot = int16_t(w);
                        if (!m.all_scattering) {
                            tr.coh_idx = int16_t(srunner.coh_pool.size());
                            srunner.coh_pool.push_back(unpolarized_coherency2(m.world_dir(dir_l)));
                            srunner.exact_pool.push_back({br.point, dir_l});
                        } else {
                            tr.coh_idx = -1;
                        }
                        tr.splits = 0; tr.bounces = 0; tr.incidence = -1.0f;
                        tr.flags = 1u;
                        ++sb.stats.histories;
                        srunner.layer_q[br.layer].push_back(tr);
                        active_slots[n_active++] = w;
                    }
                    if (n_active == 0) continue;
                    srunner.pump_queues<TissueMode::ForwardStokesOD>(
                        m.hasFiber ? &sb.fiber[k] : nullptr, sb.stokesIncidence.get(), slot_det);
                    for (int idx = 0; idx < n_active; idx++) {
                        const int w = active_slots[idx];
                        const double value = slot_det[w];
                        if (value <= 0.0) continue;
                        const auto &br = runner.births[w];
                        const int z = m.iz(m.layers[br.layer], br.point.z);
                        if (capture_wanted && n_win_cands < 4)
                            win_cands[n_win_cands++] = {hist_ids[w], k};
                        sb.accepted++;
                        sb.detected[k] += value;
                        sb.depthSignal[z] += value;
                        if (br.point.z <= m.depth) sb.target += value;
                        if (m.maps) sb.originMap[size_t(z) * m.nx + m.ix(br.point.x)] += value;
                    }
                }
            }
        }
        // Passive zero-overhead 1-ray path replay (guarantees paths:true is 100% bit-identical to paths:false!)
        if (capture_wanted && sb.paths.empty()) {
            if (adjoint && cap_pump_id >= 0) {
                SubBatch dummy;
                WavefrontRunner rr(m, worker, m.bands[0], true, dummy);
                rr.slot_paths.resize(1);
                ExitedRay er;
                er.ray = m.generate_pump_fast(seed, seed_mix, uint32_t(cap_pump_id));
                er.rng = Xoshiro128::from_seed(seed + uint64_t(cap_pump_id));
                er.birth = Xoshiro128::from_seed(seed + uint64_t(cap_pump_id) + UINT64_C(0x3eadc6446));
                er.birth_sum = 0; er.birth_layer = -1;
                er.steps = 0; er.slot = 0; er.splits = 0; er.bounces = 0; er.incidence = -1;
                er.capture = true;
                rr.trace_external(er, nullptr, nullptr, true, &rr.slot_paths[0], true, true);
                rr.pump_queues<TissueMode::ForwardStokesOD>(nullptr, nullptr, nullptr);
                if (!rr.slot_paths[0].empty())
                    runner.save_path_out("pump", m.bands[0].wave->wavelength, rr.slot_paths[0]);
            } else if (!adjoint && n_win_cands > 0) {
                for (int ci = 0; ci < n_win_cands && sb.paths.empty(); ci++) {
                    const uint32_t wid = win_cands[ci].first;
                    const int wk = win_cands[ci].second;
                    SubBatch dummy;
                    dummy.layerTrack.assign(m.layers.size(), 0.0);
                    WavefrontRunner rr(m, worker, m.bands[0], true, dummy);
                    rr.slot_paths.resize(1);
                    rr.births[0].sum = 0; rr.births[0].layer = -1; rr.births[0].hasPath = false;
                    ExitedRay er;
                    er.ray = m.generate_pump_fast(seed, seed_mix, wid);
                    er.rng = Xoshiro128::from_seed(seed + uint64_t(wid));
                    er.birth = Xoshiro128::from_seed(seed + uint64_t(wid) + UINT64_C(0x3eadc6446));
                    er.birth_sum = 0; er.birth_layer = -1;
                    er.steps = 0; er.slot = 0; er.splits = 0; er.bounces = 0; er.incidence = -1;
                    er.capture = true;
                    rr.trace_external(er, nullptr, nullptr, true, &rr.slot_paths[0], true, false);
                    rr.pump_queues<TissueMode::ForwardPumpNoMap>(nullptr, nullptr, nullptr);
                    const auto &br = rr.births[0];
                    if (br.layer < 0 || !br.hasPath || br.pumpPath.size() >= 255) continue;
                    const Band &sband = m.bands[wk + 1];
                    WavefrontRunner sr(m, worker, sband, false, dummy);
                    sr.slot_paths.resize(1);
                    Xoshiro128 srng = Xoshiro128::from_seed(
                        seed + uint64_t(wid) + (uint64_t(wk + 1) << 36) + UINT64_C(0x51a7c3d9));
                    const Vec3 dir_l = m.local_dir(srng.sphere());
                    TissueRay tr{};
                    tr.px = float(br.point.x); tr.py = float(br.point.y); tr.pz = float(br.point.z);
                    tr.dx = float(dir_l.x); tr.dy = float(dir_l.y); tr.dz = float(dir_l.z);
                    tr.flux = 0.0; tr.init_flux = br.sum * m.layers[br.layer].strength[wk];
                    tr.birth_layer = -1; std::memcpy(tr.rs, srng.s, sizeof(tr.rs));
                    tr.li = int8_t(br.layer); tr.steps = 0; tr.slot = 0; tr.coh_idx = -1;
                    tr.splits = 0; tr.bounces = 0; tr.incidence = -1.0f; tr.flags = 3u;
                    sr.slot_paths[0].push_back(m.world(br.point));
                    sr.layer_q[br.layer].push_back(tr);
                    double det0 = 0.0;
                    sr.pump_queues<TissueMode::ForwardStokesOD>(nullptr, nullptr, &det0);
                    if (det0 > 0.0 && sr.slot_paths[0].size() < 256) {
                        std::vector<Vec3> pp = br.pumpPath;
                        pp.push_back(m.world(br.point));
                        runner.save_path_out("pump", m.bands[0].wave->wavelength, pp);
                        runner.save_path_out("stokes", sband.wave->wavelength, sr.slot_paths[0]);
                    }
                }
            }
        }
        if (!adjoint) {
            for (size_t li = 0; li < m.layers.size(); li++) {
                const double track = sb.layerTrack[li];
                for (int k = 0; k < peaks; k++)
                    sb.generated[k] += track * m.layers[li].strength[k];
            }
        }
    }

    void run_reverse_subbatch(Scene &worker, SubBatch &sb, int j, int s, int k, bool capture_wanted,
                              int rev_sub_per_batch = -1) {
        const Band &band = m.bands[k + 1];
        const int eff_s = rev_sub_per_batch > 0 ? rev_sub_per_batch : sub_per_batch;
        const int stride = batches * eff_s;
        const int start_i = j + batches * s;
        const double inv_count = 1.0 / double(count);
        WavefrontRunner runner(m, worker, band, false, sb);
        int64_t cap_rev_id = -1;

        for (int base = start_i; base < count; base += stride * WavefrontRunner::W) {
            if (m.cancel.load(std::memory_order_relaxed)) throw std::runtime_error("CANCELLED");
            int w_cnt = 0;
            uint32_t hist_ids[WavefrontRunner::W];
            for (int w = 0; w < WavefrontRunner::W; w++) {
                const int i = base + w * stride;
                if (i >= count) break;
                hist_ids[w_cnt++] = uint32_t(i);
            }
            if (w_cnt == 0) break;

            runner.coh_pool.clear();
            runner.exact_pool.clear();
            for (int w = 0; w < w_cnt; w++) {
                const uint32_t i = hist_ids[w];
                Xoshiro128 rng = Xoshiro128::from_seed(seed + (uint64_t(k + 1) << 32) + uint64_t(i));
                ExitedRay er;
                er.ray = m.reverse_source(rng, band);
                er.ray.flux *= inv_count;
                er.rng = rng;
                er.birth_sum = 0; er.birth_layer = -1;
                er.steps = 0; er.slot = w; er.splits = 0; er.bounces = 0; er.incidence = -1;
                er.capture = false;
                const uint64_t ent_before = sb.stats.entered;
                runner.trace_external(er, nullptr, nullptr, false, nullptr, true, k >= peaks);
                if (capture_wanted && cap_rev_id < 0 && sb.stats.entered > ent_before)
                    cap_rev_id = int64_t(i);
            }

            if (k < peaks) {
                if (use_f32_grid) runner.pump_queues<TissueMode::AdjointDepositF32>(nullptr, nullptr, nullptr);
                else runner.pump_queues<TissueMode::AdjointDepositF64>(nullptr, nullptr, nullptr);
            } else {
                runner.pump_queues<TissueMode::ForwardStokesOD>(nullptr, nullptr, nullptr);
            }
        }
        if (capture_wanted && sb.paths.empty() && cap_rev_id >= 0) {
            SubBatch dummy;
            WavefrontRunner rr(m, worker, band, false, dummy);
            rr.slot_paths.resize(1);
            Xoshiro128 rng = Xoshiro128::from_seed(seed + (uint64_t(k + 1) << 32) + uint64_t(cap_rev_id));
            ExitedRay er;
            er.ray = m.reverse_source(rng, band);
            er.ray.flux *= inv_count;
            er.rng = rng;
            er.birth_sum = 0; er.birth_layer = -1;
            er.steps = 0; er.slot = 0; er.splits = 0; er.bounces = 0; er.incidence = -1;
            er.capture = true;
            rr.trace_external(er, nullptr, nullptr, true, &rr.slot_paths[0], true, true);
            rr.pump_queues<TissueMode::ForwardStokesOD>(nullptr, nullptr, nullptr);
            if (!rr.slot_paths[0].empty())
                runner.save_path_out("reverse", band.wave->wavelength, rr.slot_paths[0]);
        }
    }

    template <class Pool, class BlockVec>
    void overlap_impl(Pool &pool, int k, const Grid &pump, const BlockVec &bp_grids,
                      const BlockVec &br_grids, Grid &reverse,
                      Grid &detected, Grid &generated, Grid &depth, double &target) {
        const int slice = m.nx * m.nx;
        const size_t n_threads = std::min<size_t>(pool.capacity(), size_t(m.nz));
        std::vector<double> z_gen(m.nz, 0.0), z_det(m.nz, 0.0), z_tgt(m.nz, 0.0);
        std::vector<std::array<double, batches>> z_omit(m.nz);
        for (auto &arr : z_omit) arr.fill(0.0);

        auto process_z = [&](int z) {
            const int li = m.layerAt[z];
            const Layer &l = m.layers[li];
            const double n = m.bands[k + 1].media[li].n;
            const double scale = 1.0 / (4.0 * physics::PI * n * n * l.dz);
            const double strength = l.strength[k];
            const double fraction = std::clamp((m.depth - m.zEdges[z]) / l.dz, 0.0, 1.0);
            const int first = z * slice;
            double *__restrict__ rev = reverse.data() + first;
            const double *__restrict__ pmp = pump.data() + first;
            const double *__restrict__ invA = m.inverseArea.data();

            for (int i = 0; i < slice; i++) rev[i] = double(br_grids[0][size_t(first + i)]);
            for (int b = 1; b < batches; b++) {
                const auto *__restrict__ src = br_grids[b].data() + first;
                for (int i = 0; i < slice; i++) rev[i] += double(src[i]);
            }

            int active_idx[4096];
            int n_act = 0;
            double lg = 0, ld = 0;
            for (int i = 0; i < slice; i++) {
                const double p_val = pmp[i];
                const double r_val = rev[i];
                const double born = p_val * strength;
                lg += born;
                if (r_val > 0.0) {
                    const double prob = r_val * scale * invA[i];
                    if (m.maps) {
                        const int pixel = z * m.nx + (i % m.nx);
                        sensitivity[pixel] += prob * m.widths[i / m.nx] / (2.0 * m.half * peaks);
                    }
                    if (p_val > 0.0) {
                        const double value = born * prob;
                        ld += value;
                        if (m.maps) {
                            const int pixel = z * m.nx + (i % m.nx);
                            signal[pixel] += value;
                        }
                        active_idx[n_act++] = i;
                    }
                }
            }
            z_gen[z] = lg; z_det[z] = ld; z_tgt[z] = fraction * ld;

            if (n_act > 0 && strength > 0.0) {
                for (int b = 0; b < batches; b++) {
                    const auto *__restrict__ bp_s = bp_grids[b].data() + first;
                    const auto *__restrict__ br_s = br_grids[b].data() + first;
                    double omitted = 0.0;
                    for (int a = 0; a < n_act; a++) {
                        const int i = active_idx[a];
                        omitted += (pmp[i] - double(bp_s[i])) * (rev[i] - double(br_s[i])) * invA[i];
                    }
                    z_omit[z][b] = omitted * strength * scale;
                }
            }
        };

        if (n_threads <= 1) {
            for (int z = 0; z < m.nz; z++) process_z(z);
        } else {
            std::atomic<int> next_z{0};
            pool.run(n_threads, [&](size_t) {
                for (int z; (z = next_z.fetch_add(1, std::memory_order_relaxed)) < m.nz;)
                    process_z(z);
            });
        }

        for (int z = 0; z < m.nz; z++) {
            const int li = m.layerAt[z];
            const Layer &l = m.layers[li];
            const double fraction = std::clamp((m.depth - m.zEdges[z]) / l.dz, 0.0, 1.0);
            generated[k] += z_gen[z];
            detected[k] += z_det[z];
            depth[z] += z_det[z];
            target += z_tgt[z];
            for (int b = 0; b < batches; b++) {
                blocks[b].detected[k] += z_omit[z][b];
                blocks[b].target += fraction * z_omit[z][b];
            }
        }
    }

    void glass_overlap(int k, const Grid &gpump, const std::vector<Grid> &bgp_grids,
                       const std::vector<Grid> &bgr_grids, Grid &grev,
                       const std::vector<std::array<double, batches>> &batch_pump_sums,
                       std::vector<GlassOpticOut> &out) const {
        const size_t total_sz = gpump.size();
        std::memcpy(grev.data(), bgr_grids[0].data(), total_sz * sizeof(double));
        for (int b = 1; b < batches; b++) add_raw(grev.data(), bgr_grids[b].data(), total_sz);

        const auto &wave = *m.bands[k + 1].wave;
        const double energy = m.pump.wavelengths.front() / wave.wavelength;
        const double *__restrict__ invV = m.glass->inverseVolume.data();
        const double *__restrict__ pmp = gpump.data();
        const double *__restrict__ rev = grev.data();
        std::vector<int> act;

        for (size_t j = 0; j < m.glass->volumes.size(); j++) {
            const auto &v = m.glass->volumes[j];
            const double pumpTrack = out[j].pumpTrackWmm;
            const double generated = energy * pumpTrack;
            if (pumpTrack <= 0.0) {
                out[j].bands.push_back({generated, 0.0, false, 0.0, false, 0.0});
                continue;
            }
            const double n = m.prepared.material(wave, v.solid->id).n;
            const double scale = energy / (4.0 * physics::PI * n * n);
            const int start = v.offset, end = v.offset + m.glass->size;
            act.clear();
            double response = 0.0;
            for (int i = start; i < end; i++) {
                const double iv = invV[i];
                if (iv > 0.0 && pmp[i] > 0.0 && rev[i] > 0.0) {
                    response += pmp[i] * rev[i] * iv;
                    act.push_back(i);
                }
            }
            response *= scale;
            RatioError err, eff;
            if (!act.empty()) {
                for (int b = 0; b < batches; b++) {
                    const double left = 1.0 - double((count + batches - 1 - b) / batches) / count;
                    const double *__restrict__ bp = bgp_grids[b].data();
                    const double *__restrict__ br = bgr_grids[b].data();
                    double omitted = 0.0;
                    for (int i : act) omitted += (pmp[i] - bp[i]) * (rev[i] - br[i]) * invV[i];
                    const double path = pumpTrack - batch_pump_sums[j][b];
                    err.omit(omitted * scale, left * left);
                    eff.omit(omitted * scale, left * path * energy);
                }
            }
            if (!std::isfinite(generated + response))
                throw std::runtime_error("Non-finite glass Raman estimate.");
            GlassBandOut gb;
            gb.generatedPerCoefficient = generated;
            gb.detectedPerCoefficient = response;
            gb.hasSE = err.compute(gb.standardErrorPerCoefficient);
            gb.hasEffSE = eff.compute(gb.efficiencyStandardError);
            out[j].bands.push_back(gb);
        }
    }

    template <class Pool>
    SolverOutput run(Pool &pool, std::vector<Scene> &workers) {
        const auto start = Clock::now();
        const int S = sub_per_batch;
        const size_t n_threads = std::min<size_t>(pool.capacity(), size_t(batches * S));
        const size_t pool_slots = S > 1 ? std::min<size_t>(size_t(batches * S), n_threads + size_t(S) * 2) : 0;

        std::vector<Grid> *bp_ptr, *br_ptr, *bgp_ptr, *bgr_ptr;
        std::vector<FGrid> *bfp_ptr, *bfr_ptr;
        std::deque<Grid> *sg_ptr, *sgg_ptr;
        std::deque<FGrid> *sfg_ptr;
        ensure_grids(bp_ptr, br_ptr, bfp_ptr, bfr_ptr, bgp_ptr, bgr_ptr, sg_ptr, sfg_ptr, sgg_ptr, pool_slots);
        auto &bp = *bp_ptr; auto &br = *br_ptr;
        auto &bfp = *bfp_ptr; auto &bfr = *bfr_ptr;
        auto &bgp = *bgp_ptr; auto &bgr = *bgr_ptr;
        auto &sg = *sg_ptr; auto &sfg = *sfg_ptr; auto &sgg = *sgg_ptr;

        const bool has_glass = adjoint && !m.glass->volumes.empty();
        const size_t cell_sz = adjoint ? size_t(m.cells) : (m.maps ? size_t(m.nx) * m.nz : 0);
        const size_t glass_sz = has_glass ? m.glass->inverseVolume.size() : 0;

        auto run_phase = [&](bool is_pump, int rev_k) {
            const int total_tasks = batches * S;
            const size_t phase_cell_sz = (is_pump || rev_k < peaks) ? cell_sz : 0;
            if (S == 1) {
                std::atomic<int> next{0};
                pool.run(std::min<size_t>(pool.capacity(), batches), [&](size_t w) {
                    for (int j; (j = next.fetch_add(1, std::memory_order_relaxed)) < batches;) {
                        SubBatch sb;
                        if (phase_cell_sz > 0) {
                            if (use_f32_grid) {
                                FGrid &g = is_pump ? bfp[j] : bfr[j];
                                std::memset(g.data(), 0, phase_cell_sz * sizeof(float));
                                sb.fgrid = g.data();
                            } else {
                                Grid &g = is_pump ? bp[j] : br[j];
                                std::memset(g.data(), 0, phase_cell_sz * sizeof(double));
                                sb.grid = g.data();
                            }
                        }
                        if (glass_sz > 0) {
                            Grid &gg = is_pump ? bgp[j] : bgr[j];
                            std::memset(gg.data(), 0, glass_sz * sizeof(double));
                            sb.glassField = &gg;
                        }
                        const bool cap = m.paths && (is_pump || (j % peaks == rev_k && blocks[j].paths.size() < 2));
                        if (is_pump) run_pump_subbatch(workers[w], sb, j, 0, cap);
                        else run_reverse_subbatch(workers[w], sb, j, 0, rev_k, cap);
                        auto &b = blocks[j];
                        b.stats.add(sb.stats);
                        if (is_pump) {
                            b.elastic += sb.elastic;
                            if (m.comparisonObject && sb.laserIncidence) b.laserIncidence->add(*sb.laserIncidence);
                            if (!adjoint) {
                                if (m.comparisonObject && sb.stokesIncidence) b.stokesIncidence->add(*sb.stokesIncidence);
                                for (size_t k = 0; k < sb.fiber.size(); k++) b.fiber[k].add(sb.fiber[k]);
                                add(b.depthSignal, sb.depthSignal);
                                add(b.generated, sb.generated);
                                add(b.detected, sb.detected);
                                b.target += sb.target;
                                b.accepted += sb.accepted;
                                if (m.maps) add(b.originMap, sb.originMap);
                            }
                        }
                        for (auto &po : sb.paths) b.paths.push_back(std::move(po));
                    }
                });
                return;
            }

            std::mutex pool_mtx;
            std::vector<int> free_slots;
            free_slots.reserve(pool_slots);
            for (int i = int(pool_slots) - 1; i >= 0; i--) free_slots.push_back(i);

            std::vector<SubBatch> subs(static_cast<size_t>(total_tasks));
            std::vector<int> slot_id(static_cast<size_t>(total_tasks), -1);
            std::array<std::atomic<int>, batches> remaining;
            for (auto &r : remaining) r.store(S, std::memory_order_relaxed);

            std::atomic<int> next_task{0};
            pool.run(n_threads, [&](size_t w) {
                for (int tid; (tid = next_task.fetch_add(1, std::memory_order_relaxed)) < total_tasks;) {
                    const int j = tid / S, s = tid % S;
                    auto &sb = subs[size_t(tid)];
                    int my_slot = -1;
                    if (phase_cell_sz > 0 || glass_sz > 0) {
                        if (s == 0) {
                            if (phase_cell_sz > 0) {
                                if (use_f32_grid) {
                                    FGrid &g = is_pump ? bfp[j] : bfr[j];
                                    std::memset(g.data(), 0, phase_cell_sz * sizeof(float));
                                    sb.fgrid = g.data();
                                } else {
                                    Grid &g = is_pump ? bp[j] : br[j];
                                    std::memset(g.data(), 0, phase_cell_sz * sizeof(double));
                                    sb.grid = g.data();
                                }
                            }
                            if (glass_sz > 0) {
                                Grid &gg = is_pump ? bgp[j] : bgr[j];
                                std::memset(gg.data(), 0, glass_sz * sizeof(double));
                                sb.glassField = &gg;
                            }
                        } else {
                            {
                                std::lock_guard<std::mutex> lk(pool_mtx);
                                if (!free_slots.empty()) {
                                    my_slot = free_slots.back();
                                    free_slots.pop_back();
                                } else {
                                    const size_t cur_sz = std::max({sg.size(), sfg.size(), sgg.size()});
                                    my_slot = int(cur_sz);
                                    if (phase_cell_sz > 0) {
                                        if (use_f32_grid) while (sfg.size() <= size_t(my_slot)) sfg.emplace_back(phase_cell_sz, 0.0f);
                                        else while (sg.size() <= size_t(my_slot)) sg.emplace_back(phase_cell_sz, 0.0);
                                    }
                                    if (glass_sz > 0)
                                        while (sgg.size() <= size_t(my_slot)) sgg.emplace_back(glass_sz, 0.0);
                                }
                            }
                            slot_id[size_t(tid)] = my_slot;
                            if (phase_cell_sz > 0) {
                                if (use_f32_grid) {
                                    std::memset(sfg[my_slot].data(), 0, phase_cell_sz * sizeof(float));
                                    sb.fgrid = sfg[my_slot].data();
                                } else {
                                    std::memset(sg[my_slot].data(), 0, phase_cell_sz * sizeof(double));
                                    sb.grid = sg[my_slot].data();
                                }
                            }
                            if (glass_sz > 0) {
                                std::memset(sgg[my_slot].data(), 0, glass_sz * sizeof(double));
                                sb.glassField = &sgg[my_slot];
                            }
                        }
                    }

                    const bool cap = m.paths && (is_pump || (j % peaks == rev_k && blocks[j].paths.size() < 2));
                    if (is_pump) run_pump_subbatch(workers[w], sb, j, s, cap);
                    else run_reverse_subbatch(workers[w], sb, j, s, rev_k, cap);

                    if (remaining[j].fetch_sub(1, std::memory_order_acq_rel) == 1) {
                        auto &b = blocks[j];
                        const bool need_path = m.paths && (is_pump ? b.paths.empty() : (j % peaks == rev_k && b.paths.size() < 2));
                        bool got_path = false;
                        for (int ss = 0; ss < S; ss++) {
                            const int t_idx = j * S + ss;
                            auto &sub = subs[size_t(t_idx)];
                            if (ss > 0) {
                                const int sl = slot_id[size_t(t_idx)];
                                if (phase_cell_sz > 0 && sl >= 0) {
                                    if (use_f32_grid) add_raw((is_pump ? bfp[j] : bfr[j]).data(), sfg[sl].data(), phase_cell_sz);
                                    else add_raw((is_pump ? bp[j] : br[j]).data(), sg[sl].data(), phase_cell_sz);
                                }
                                if (glass_sz > 0 && sl >= 0)
                                    add_raw((is_pump ? bgp[j] : bgr[j]).data(), sgg[sl].data(), glass_sz);
                            }
                            b.stats.add(sub.stats);
                            if (is_pump) {
                                b.elastic += sub.elastic;
                                if (m.comparisonObject && sub.laserIncidence) b.laserIncidence->add(*sub.laserIncidence);
                                if (!adjoint) {
                                    if (m.comparisonObject && sub.stokesIncidence) b.stokesIncidence->add(*sub.stokesIncidence);
                                    for (size_t k = 0; k < sub.fiber.size(); k++) b.fiber[k].add(sub.fiber[k]);
                                    add(b.depthSignal, sub.depthSignal);
                                    add(b.generated, sub.generated);
                                    add(b.detected, sub.detected);
                                    b.target += sub.target;
                                    b.accepted += sub.accepted;
                                    if (m.maps) add(b.originMap, sub.originMap);
                                }
                            }
                            if (need_path && !got_path && !sub.paths.empty()) {
                                for (auto &po : sub.paths) b.paths.push_back(std::move(po));
                                got_path = true;
                            }
                        }
                        if (phase_cell_sz > 0 || glass_sz > 0) {
                            std::lock_guard<std::mutex> lk(pool_mtx);
                            for (int ss = 1; ss < S; ss++) {
                                const int sl = slot_id[size_t(j * S + ss)];
                                if (sl >= 0) free_slots.push_back(sl);
                            }
                        }
                    }
                }
            });
        };

        run_phase(true, 0);

        Grid local_pump, local_rev, local_gpump, local_grev;
        Grid &pump = scratch ? scratch->merged_pump : local_pump;
        Grid &rev_buf = scratch ? scratch->merged_rev : local_rev;
        Grid &gpump = scratch ? scratch->merged_gpump : local_gpump;
        Grid &grev_buf = scratch ? scratch->merged_grev : local_grev;
        if (cell_sz > 0) {
            pump.assign(cell_sz, 0.0);
            if (adjoint) rev_buf.resize(cell_sz);
        }
        if (glass_sz > 0) {
            gpump.assign(glass_sz, 0.0);
            grev_buf.resize(glass_sz);
        }

        Grid depth(m.nz, 0.0), generated(peaks, 0.0), detected(peaks, 0.0);
        std::vector<GlassOpticOut> glass_out;
        std::vector<std::array<double, batches>> batch_pump_sums;
        double elastic = 0, target = 0;
        uint64_t accepted = 0;
        std::vector<FiberBudget> fibers(peaks);
        FiberBudget fiber;

        for (int j = 0; j < batches; j++) {
            auto &b = blocks[j];
            if (cell_sz > 0) {
                if (use_f32_grid) {
                    const float *__restrict__ s = bfp[j].data();
                    double *__restrict__ d = pump.data();
                    for (size_t i = 0; i < cell_sz; i++) d[i] += double(s[i]);
                } else {
                    add_raw(pump.data(), bp[j].data(), cell_sz);
                }
            }
            if (glass_sz > 0) add_raw(gpump.data(), bgp[j].data(), glass_sz);
            elastic += b.elastic;
            if (adjoint) {
                for (const auto &l : m.layers) {
                    double path = 0.0;
                    const size_t first = size_t(l.first) * m.nx * m.nx;
                    const size_t len = size_t(l.count) * m.nx * m.nx;
                    if (use_f32_grid) {
                        const float *p = bfp[j].data() + first;
                        for (size_t i = 0; i < len; i++) path += double(p[i]);
                    } else {
                        const double *p = bp[j].data() + first;
                        for (size_t i = 0; i < len; i++) path += p[i];
                    }
                    for (int k = 0; k < peaks; k++)
                        b.generated[k] += path * l.strength[k];
                }
            } else {
                for (size_t k = 0; k < b.fiber.size(); k++) {
                    fibers[k].add(b.fiber[k]);
                    fiber.add(b.fiber[k]);
                }
                add(depth, b.depthSignal);
                add(generated, b.generated);
                add(detected, b.detected);
                target += b.target;
                accepted += b.accepted;
                if (m.maps) add(signal, b.originMap);
            }
        }

        if (adjoint) {
            if (has_glass) {
                glass_out.resize(m.glass->volumes.size());
                batch_pump_sums.resize(m.glass->volumes.size());
                for (size_t j = 0; j < m.glass->volumes.size(); j++) {
                    const auto &v = m.glass->volumes[j];
                    glass_out[j].object = v.solid->id;
                    glass_out[j].pumpTrackWmm = std::accumulate(
                        gpump.data() + v.offset, gpump.data() + v.offset + m.glass->size, 0.0);
                    for (int b = 0; b < batches; b++) {
                        batch_pump_sums[j][b] = std::accumulate(
                            bgp[b].data() + v.offset, bgp[b].data() + v.offset + m.glass->size, 0.0);
                    }
                }
            }
            const int num_rev = int(m.bands.size()) - 1;
            std::array<std::vector<Grid>, RamanScratch::max_band_slots> local_mbr, local_mbgr;
            std::array<std::vector<FGrid>, RamanScratch::max_band_slots> local_mbfr;
            auto &mbr = scratch ? scratch->multi_br : local_mbr;
            auto &mbfr = scratch ? scratch->multi_bfr : local_mbfr;
            auto &mbgr = scratch ? scratch->multi_bgr : local_mbgr;

            auto prep_slot = [](auto &vec, size_t n, size_t sz) {
                if (sz == 0) return;
                if (vec.size() < n) vec.resize(n);
                for (size_t i = 0; i < n; i++)
                    if (vec[i].size() != sz) vec[i].resize(sz);
            };

            for (int k0 = 0; k0 < num_rev;) {
                const int max_B = (cell_sz <= 65536 || k0 >= peaks) ? RamanScratch::max_band_slots : 2;
                const int B = std::min(num_rev - k0, max_B);
                if (B == 1) {
                    run_phase(false, k0);
                    if (k0 < peaks) {
                        if (use_f32_grid) overlap_impl(pool, k0, pump, bfp, bfr, rev_buf, detected, generated, depth, target);
                        else overlap_impl(pool, k0, pump, bp, br, rev_buf, detected, generated, depth, target);
                    }
                    if (has_glass)
                        glass_overlap(k0, gpump, bgp, bgr, grev_buf, batch_pump_sums, glass_out);
                    k0 += 1;
                    continue;
                }

                // Multi-band parallel dispatch: B * batches (up to 64) independent S=1 tasks in ONE barrier!
                for (int bs = 0; bs < B; bs++) {
                    const int k = k0 + bs;
                    const size_t psz = (k < peaks) ? cell_sz : 0;
                    if (psz > 0) {
                        if (use_f32_grid) prep_slot(mbfr[bs], batches, psz);
                        else prep_slot(mbr[bs], batches, psz);
                    }
                    if (glass_sz > 0) prep_slot(mbgr[bs], batches, glass_sz);
                }

                const int total_tasks = B * batches;
                std::vector<SubBatch> msubs(static_cast<size_t>(total_tasks));
                std::atomic<int> next_t{0};
                pool.run(std::min<size_t>(pool.capacity(), size_t(total_tasks)), [&](size_t w) {
                    for (int tid; (tid = next_t.fetch_add(1, std::memory_order_relaxed)) < total_tasks;) {
                        const int bs = tid / batches;
                        const int j = tid % batches;
                        const int k = k0 + bs;
                        const size_t psz = (k < peaks) ? cell_sz : 0;
                        auto &sb = msubs[size_t(tid)];
                        if (psz > 0) {
                            if (use_f32_grid) {
                                std::memset(mbfr[bs][j].data(), 0, psz * sizeof(float));
                                sb.fgrid = mbfr[bs][j].data();
                            } else {
                                std::memset(mbr[bs][j].data(), 0, psz * sizeof(double));
                                sb.grid = mbr[bs][j].data();
                            }
                        }
                        if (glass_sz > 0) {
                            std::memset(mbgr[bs][j].data(), 0, glass_sz * sizeof(double));
                            sb.glassField = &mbgr[bs][j];
                        }
                        const bool cap = m.paths && (j % peaks == k && blocks[j].paths.size() < 2);
                        run_reverse_subbatch(workers[w], sb, j, 0, k, cap, 1);
                    }
                });
                for (int bs = 0; bs < B; bs++) {
                    const int k = k0 + bs;
                    for (int j = 0; j < batches; j++) {
                        auto &sb = msubs[size_t(bs * batches + j)];
                        auto &b = blocks[j];
                        b.stats.add(sb.stats);
                        if (m.paths && j % peaks == k && b.paths.size() < 2 && !sb.paths.empty()) {
                            for (auto &po : sb.paths) b.paths.push_back(std::move(po));
                        }
                    }
                    if (k < peaks) {
                        if (use_f32_grid) overlap_impl(pool, k, pump, bfp, mbfr[bs], rev_buf, detected, generated, depth, target);
                        else overlap_impl(pool, k, pump, bp, mbr[bs], rev_buf, detected, generated, depth, target);
                    }
                    if (has_glass)
                        glass_overlap(k, gpump, bgp, mbgr[bs], grev_buf, batch_pump_sums, glass_out);
                }
                k0 += B;
            }
        }

        Grid mean(peaks + 1, 0.0), variance(peaks + 1, 0.0);
        std::vector<RatioError> efficiency(peaks + 1);
        RatioError coupling;
        double targetMean = 0, elasticMean = 0, targetVariance = 0, elasticVariance = 0;
        Counters stats;
        for (int j = 0; j < batches; j++) {
            auto &b = blocks[j];
            const double left = 1.0 - double((count + batches - 1 - j) / batches) / count;
            for (int k = 0; k < peaks; k++) {
                b.detected[k] = adjoint ? b.detected[k] / (left * left) : (detected[k] - b.detected[k]) / left;
                mean[k] += b.detected[k] / batches;
                b.generated[k] = (generated[k] - b.generated[k]) / left;
                efficiency[k].omit(b.detected[k], b.generated[k]);
            }
            efficiency[peaks].omit(total(b.detected), total(b.generated));
            if (!b.fiber.empty()) {
                FiberBudget omit;
                for (const auto &f : b.fiber) omit.add(f);
                if (fiber.hits > omit.hits)
                    coupling.omit(fiber.accepted - omit.accepted, fiber.front - omit.front);
            }
            mean[peaks] += total(b.detected) / batches;
            b.target = adjoint ? b.target / (left * left) : (target - b.target) / left;
            b.elastic = (elastic - b.elastic) / left;
            targetMean += b.target / batches;
            elasticMean += b.elastic / batches;
            stats.add(b.stats);
        }
        for (const auto &b : blocks) {
            targetVariance += (b.target - targetMean) * (b.target - targetMean);
            elasticVariance += (b.elastic - elasticMean) * (b.elastic - elasticMean);
            for (int k = 0; k <= peaks; k++) {
                const double delta = (k == peaks ? total(b.detected) : b.detected[k]) - mean[k];
                variance[k] += delta * delta;
            }
        }
        for (double &v : variance) v = std::sqrt(v * (batches - 1) / batches);
        if (!std::isfinite(total(detected) + total(generated) + elastic))
            throw std::runtime_error("Non-finite Raman estimate.");

        SolverOutput out;
        out.present = true;
        out.generated = std::move(generated);
        out.detected = std::move(detected);
        out.depth = std::move(depth);
        out.target = target;
        out.elasticPower = elastic;
        out.elasticStandardError = std::sqrt(elasticVariance * (batches - 1) / batches);
        out.targetStandardError = std::sqrt(targetVariance * (batches - 1) / batches);
        out.standardErrors = std::move(variance);
        out.tissueSteps = stats.steps;
        out.pumpSplits = stats.pumpSplits;
        out.edgeLosses = stats.edges;
        out.entries = stats.entered;
        out.histories = stats.histories;
        out.internalRoulette = stats.internalRoulette;
        out.truncated = stats.truncated;

        if (m.comparisonObject) {
            Incidence laser, stokes;
            for (const auto &b : blocks) {
                if (b.laserIncidence) laser.add(*b.laserIncidence);
                if (b.stokesIncidence) stokes.add(*b.stokesIncidence);
            }
            out.laserIncidence = laser.summarize();
            if (!adjoint) out.stokesIncidence = stokes.summarize();
        }
        if (m.paired) {
            out.hasOmissions = true;
            out.omissions.reserve(batches);
            for (const auto &b : blocks)
                out.omissions.push_back({b.elastic, total(b.detected), b.detected});
        }
        if (!glass_out.empty()) {
            out.glass.present = true;
            out.glass.nx = m.glass->nx;
            out.glass.nz = m.glass->nz;
            out.glass.optics = std::move(glass_out);
        }
        out.hasEfficiencyError.resize(peaks + 1, false);
        out.efficiencyErrors.resize(peaks + 1, 0.0);
        for (int k = 0; k <= peaks; k++)
            out.hasEfficiencyError[k] = efficiency[k].compute(out.efficiencyErrors[k]);
        if (!adjoint && m.hasFiber) {
            out.fiber.present = true;
            out.fiber.total = fiber;
            out.fiber.hasCouplingSE = coupling.compute(out.fiber.couplingStandardError);
            out.fiber.peaks = std::move(fibers);
        }
        if (m.paths) {
            out.hasPaths = true;
            for (auto &b : blocks)
                for (auto &po : b.paths) out.paths.push_back(std::move(po));
        }
        if (!adjoint) {
            out.hasAcceptedPackets = true;
            out.acceptedPackets = accepted;
        }
        if (m.maps) {
            out.hasMaps = true;
            if (adjoint) {
                for (int z = 0; z < m.nz; z++) {
                    const double denom_z = m.layers[m.layerAt[z]].dz * 2.0 * m.half;
                    for (int y = 0; y < m.nx; y++) {
                        const int row = (z * m.nx + y) * m.nx;
                        for (int x = 0; x < m.nx; x++)
                            excitation[z * m.nx + x] += pump[row + x] / (m.widths[x] * denom_z);
                    }
                }
                out.hasCollectionMap = true;
                out.mapCollection = std::move(sensitivity);
            } else {
                for (int z = 0; z < m.nz; z++) {
                    const double denom_z = m.layers[m.layerAt[z]].dz * 2.0 * m.half;
                    for (int x = 0; x < m.nx; x++)
                        excitation[z * m.nx + x] = pump[z * m.nx + x] / (m.widths[x] * denom_z);
                }
            }
            out.mapExcitation = std::move(excitation);
            out.mapOrigin = std::move(signal);
        }
        out.ms = std::chrono::duration<double, std::milli>(Clock::now() - start).count();
        return out;
    }
};

template <class Pool>
RamanOutput simulate_native(const Scene &scene, const FastSceneData &fast, const PreparedPhysics &prepared,
                            std::vector<Scene> &workers, Pool &pool, const std::atomic<bool> &cancel,
                            const Json &q, RamanScratch *scratch = nullptr, uint64_t scene_gen = 0) {
    const auto start = Clock::now();
    const Model m(scene, fast, prepared, cancel, q, scratch, scene_gen);
    RamanOutput out;
    out.threads = std::min<size_t>(pool.capacity(), size_t(batches));
    out.batchesCount = batches;
    out.guidedLaunch = std::any_of(m.cones.begin(), m.cones.end(),
                                   [](const auto &cone) { return cone.wide < cone.full; });
    out.inputPower = m.pump.power;
    out.xEdges = m.xEdges;
    out.zEdges = m.zEdges;
    out.layerAt = m.layerAt;
    out.fiberCores.reserve(m.receivers.size());
    for (int i : m.receivers) {
        const auto &d = scene.detectors[i];
        if (d.fiber_na >= 0)
            out.fiberCores.push_back({d.object, 1000.0 * d.width, d.fiber_na, d.fiber_core_index});
    }
    const std::string method = q.at("method").get<std::string>();
    if (method != "forward")
        out.adjoint = Solver(m, true, scratch, pool.capacity()).run(pool, workers);
    if (method != "adjoint")
        out.forward = Solver(m, false, scratch, pool.capacity()).run(pool, workers);
    out.physicalMs = std::chrono::duration<double, std::milli>(Clock::now() - start).count();
    return out;
}

} // namespace optical_fast::raman
