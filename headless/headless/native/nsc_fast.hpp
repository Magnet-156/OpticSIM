#pragma once
// High-performance native C++17/20 NSC ray tracer for Optical Workbench headless.
// Exact IEEE-754 float64 physics matching engine/native/ (compile with -ffp-contract=off,
// no -ffast-math). All fast paths preserve exact physical boundaries, validation gates,
// power conservation and unresolved-ray handling, falling back to the general path
// near rims, grazing angles, overlapping solids or GRIN media.
#include "../../engine/native/scene.hpp"
#include "../../engine/native/polarization2.hpp"
#include "../../engine/native/prepared-physics.hpp"
#include "../../engine/native/trace.hpp"
#ifdef __APPLE__
#include <Accelerate/Accelerate.h>
#endif
#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <memory>
#include <stdexcept>
#include <string>
#include <vector>

namespace optical_fast {
using namespace optical;
namespace physics = optical_native;

inline Vec3 vsub(Vec3 a, Vec3 b) { return {a.x - b.x, a.y - b.y, a.z - b.z}; }
inline double vdot(Vec3 a, Vec3 b) { return (a.x * b.x + a.y * b.y) + a.z * b.z; }

inline bool is_identity_mat(const Mat3& R) {
    return R.v[0] == 1.0 && R.v[1] == 0.0 && R.v[2] == 0.0 &&
           R.v[3] == 0.0 && R.v[4] == 1.0 && R.v[5] == 0.0 &&
           R.v[6] == 0.0 && R.v[7] == 0.0 && R.v[8] == 1.0;
}

inline bool vec_equal(Vec3 a, Vec3 b) {
    return a.x == b.x && a.y == b.y && a.z == b.z;
}

enum class InteractionKind : uint8_t { Refractive = 0, Absorbing = 1, Reflective = 2 };

enum class FastFaceKind : uint8_t {
    None = 0,
    LensFront = 1,
    LensBack = 2,
    LensFrustum = 3,
    SphereFull = 4,
    IsolatedPlaneRect = 5,
    IsolatedPlaneCircle = 6,
};

struct FastPrimitiveMeta {
    InteractionKind interaction = InteractionKind::Refractive;
    bool has_coating = false;
    bool has_exteriors = false;
    bool planar = false;
    bool guiding = false;
    bool identity_R = false;
    double inward_sign = 1.0;
    FastFaceKind fast_face = FastFaceKind::None;
    double safe_r2 = -1.0;
    double outer_r2 = -1.0;
    double safe_hx = -1.0, safe_hy = -1.0;
    double outer_hx = -1.0, outer_hy = -1.0;
    Vec3 plane_n{0, 0, 1};
    double max_curv = 0.0;
    bool frustum_cyl = false;
    double frustum_slope = 0.0;
    int volume = -1;
};

struct FastSolidMeta {
    bool isolated = false;
    bool identity_R = false;
    bool is_simple_lens = false;
    bool is_simple_box = false;
    bool is_simple_cylinder = false;
    int prim_front = -1, prim_back = -1, prim_frustum = -1;
    int box_face[6] = {-1, -1, -1, -1, -1, -1}; // 0:-x, 1:+x, 2:-y, 3:+y, 4:z=0, 5:z=height
    double min_lens_sep = 0.0;
};

struct FastDetector {
    double inv_dx = 1.0, inv_dy = 1.0, half_w = 0.0, half_h = 0.0;
    bool identity_R = false;
    bool is_rect = true;
    bool is_circle = false;
    double ap2 = 0.0;
    Vec3 outward{0, 0, 1};
};

struct FastSource {
    int object = 0, count = 0;
    uint64_t seed = 0, seed_mix = 0;
    double power = 0.0;
    bool is_sobol = false;
    bool xy_ellipse = false, ab_ellipse = false;
    bool identity_R = false;
    bool collimated = false;
    Vec3 fixed_dir{0, 0, 1};
    physics::Coherency2 fixed_coh2{};
    double sx = 0.0, sy = 0.0, tx = 0.0, ty = 0.0;
    Vec3 origin{};
    Mat3 R{};
    bool single_wl = false;
    double wl0 = 0.0;
    bool ambient_only = false;
    Constants ambient_mat{};
    bool has_fiber = false;
    double fiber_na = -1.0;
    bool fiber_radiance = true;
    bool display_all = false;
    uint32_t display_thresh = 0;
    const Source* src = nullptr;
};

inline physics::Coherency2 unpolarized_coherency2(Vec3 d) {
    int k = 0;
    if (std::abs(d.y) < std::abs(d.x)) k = 1;
    if (std::abs(d.z) < std::abs(d[k])) k = 2;
    Vec3 a{};
    a[k] = 1.0;
    Vec3 s = physics::v_cross(d, a);
    double len = physics::v_norm(s);
    s = physics::scale(s, 1.0 / len);
    Vec3 p = physics::v_cross(s, d);
    return {s, p, 0.5, 0.5, {0.0, 0.0}};
}

struct FastSceneData {
    std::vector<FastPrimitiveMeta> prim_meta;
    std::vector<FastSolidMeta> solid_meta;
    std::vector<FastDetector> det_meta;
    std::vector<FastSource> src_meta;
    std::vector<int> vol_to_solid;
    bool has_grins = false;
    bool has_unbounded_solids = false;
    bool has_unbounded_prims = false;
    bool all_isolated_simple = false;
    bool det_clear_of_solids = false;
    int single_detector = -1;
    int single_solid = -1;

    void prepare(const Scene& scene) {
        has_grins = !scene.grins.empty();
        has_unbounded_solids = !scene.spatial.unbounded_solids.empty();
        has_unbounded_prims = !scene.spatial.unbounded_primitives.empty();
        single_detector = (scene.detectors.size() == 1) ? 0 : -1;
        single_solid = (!has_unbounded_prims && scene.spatial.nodes.size() == 1 && scene.spatial.nodes[0].solid >= 0)
            ? scene.spatial.nodes[0].solid : -1;

        solid_meta.resize(scene.solids.size());
        for (size_t i = 0; i < scene.solids.size(); ++i) {
            const auto& s = scene.solids[i];
            FastSolidMeta m;
            m.isolated = !has_unbounded_solids &&
                         i < scene.spatial.ownership_neighbors.size() &&
                         scene.spatial.ownership_neighbors[i].size() == 1 &&
                         scene.spatial.ownership_neighbors[i][0] == int(i) &&
                         s.bounds.valid;
            m.identity_R = is_identity_mat(s.R);
            if (s.kind == SolidKind::Lens) {
                m.min_lens_sep = s.thickness + s.back.zmin - s.front.zmax;
            }
            solid_meta[i] = m;
        }

        const auto& cdata = scene.coating_data();
        prim_meta.resize(scene.primitives.size());
        for (size_t i = 0; i < scene.primitives.size(); ++i) {
            const auto& p = scene.primitives[i];
            const auto& surf = scene.surfaces[i];
            FastPrimitiveMeta m;
            if (surf.interaction == "absorbing") m.interaction = InteractionKind::Absorbing;
            else if (surf.interaction == "reflective") m.interaction = InteractionKind::Reflective;
            else m.interaction = InteractionKind::Refractive;
            m.has_coating = i < cdata.size() && !cdata[i].empty();
            m.has_exteriors = !surf.exteriors.empty();
            m.planar = surf.planar;
            m.guiding = surf.guiding;
            m.identity_R = is_identity_mat(p.R);
            m.inward_sign = surf.inward_sign;
            m.volume = p.volume;

            if (p.kind == GeometryKind::Frustum) {
                const double h = p.z_back - p.z_front;
                if (std::abs(h) >= 1e-15) {
                    m.frustum_slope = (p.r_back - p.r_front) / h;
                    m.frustum_cyl = (p.r_front == p.r_back);
                }
            }

            if (p.solid_slot >= 0 && size_t(p.solid_slot) < scene.solids.size() &&
                solid_meta[p.solid_slot].isolated && !has_grins) {
                const auto& s = scene.solids[p.solid_slot];
                if (s.kind == SolidKind::Lens && p.R.v == s.R.v &&
                    solid_meta[p.solid_slot].min_lens_sep > 1e-4) {
                    const double margin = 2e-6;
                    if ((p.kind == GeometryKind::Conic ||
                         (p.kind == GeometryKind::EvenPolynomial && p.sag.eval_count == 0)) &&
                        s.radius > margin && std::abs(p.sag.c) < 50.0) {
                        const double safe_r = s.radius - margin;
                        Vec3 back_origin = to_world({0, 0, s.thickness}, s.R) + s.origin;
                        if (vec_equal(p.origin, s.origin)) {
                            m.fast_face = FastFaceKind::LensFront;
                            m.safe_r2 = safe_r * safe_r;
                            m.max_curv = std::abs(p.sag.c);
                            solid_meta[p.solid_slot].prim_front = int(i);
                        } else if (norm(p.origin - back_origin) < 1e-12) {
                            m.fast_face = FastFaceKind::LensBack;
                            m.safe_r2 = safe_r * safe_r;
                            m.max_curv = std::abs(p.sag.c);
                            solid_meta[p.solid_slot].prim_back = int(i);
                        }
                    } else if (p.kind == GeometryKind::Frustum && vec_equal(p.origin, s.origin)) {
                        m.fast_face = FastFaceKind::LensFrustum;
                        solid_meta[p.solid_slot].prim_frustum = int(i);
                    }
                } else if (s.kind == SolidKind::Sphere && p.kind == GeometryKind::Sphere &&
                           vec_equal(p.origin, s.origin) && !std::isfinite(p.aperture) &&
                           s.radius > 1e-3) {
                    m.fast_face = FastFaceKind::SphereFull;
                } else if (p.kind == GeometryKind::Plane &&
                           (s.kind == SolidKind::Box || s.kind == SolidKind::Cylinder)) {
                    const double margin = 1e-5;
                    m.plane_n = m.identity_R ? Vec3{0, 0, 1} : Vec3{p.R(0, 2), p.R(1, 2), p.R(2, 2)};
                    if (p.aperture_kind == ApertureKind::Rectangle && p.width > 4 * margin && p.height > 4 * margin) {
                        m.fast_face = FastFaceKind::IsolatedPlaneRect;
                        m.safe_hx = p.width * 0.5 - margin;
                        m.safe_hy = p.height * 0.5 - margin;
                        m.outer_hx = p.width * 0.5 + margin;
                        m.outer_hy = p.height * 0.5 + margin;
                    } else if (p.aperture_kind == ApertureKind::Circle && p.aperture > 2 * margin && std::isfinite(p.aperture)) {
                        m.fast_face = FastFaceKind::IsolatedPlaneCircle;
                        const double sr = p.aperture - margin;
                        const double orad = p.aperture + margin;
                        m.safe_r2 = sr * sr;
                        m.outer_r2 = orad * orad;
                    }
                }
            }
            prim_meta[i] = m;
        }

        for (size_t i = 0; i < scene.solids.size(); ++i) {
            auto& sm = solid_meta[i];
            const auto& s = scene.solids[i];
            if (!sm.isolated || has_grins) continue;
            if (s.kind == SolidKind::Lens &&
                sm.prim_front >= 0 && sm.prim_back >= 0 && sm.prim_frustum >= 0 &&
                scene.spatial.solid_primitives[i].size() == 3) {
                sm.is_simple_lens = true;
            } else if (s.kind == SolidKind::Box && scene.spatial.solid_primitives[i].size() == 6 &&
                       s.half_x > 1e-4 && s.half_y > 1e-4 && s.height > 1e-4) {
                int found = 0;
                for (int pi : scene.spatial.solid_primitives[i]) {
                    const auto& p = scene.primitives[pi];
                    const auto& pm = prim_meta[pi];
                    if (pm.fast_face != FastFaceKind::IsolatedPlaneRect) { found = -1; break; }
                    const Vec3 lp = sm.identity_R ? vsub(p.origin, s.origin) : to_local(vsub(p.origin, s.origin), s.R);
                    const Vec3 ln = sm.identity_R ? pm.plane_n : to_local(pm.plane_n, s.R);
                    int slot = -1;
                    if (std::abs(std::abs(ln.x) - 1.0) < 1e-9 && std::abs(lp.y) < 1e-7 && std::abs(lp.z - s.height * 0.5) < 1e-7) {
                        if (std::abs(lp.x + s.half_x) < 1e-7) slot = 0;
                        else if (std::abs(lp.x - s.half_x) < 1e-7) slot = 1;
                    } else if (std::abs(std::abs(ln.y) - 1.0) < 1e-9 && std::abs(lp.x) < 1e-7 && std::abs(lp.z - s.height * 0.5) < 1e-7) {
                        if (std::abs(lp.y + s.half_y) < 1e-7) slot = 2;
                        else if (std::abs(lp.y - s.half_y) < 1e-7) slot = 3;
                    } else if (std::abs(std::abs(ln.z) - 1.0) < 1e-9 && std::abs(lp.x) < 1e-7 && std::abs(lp.y) < 1e-7) {
                        if (std::abs(lp.z) < 1e-7) slot = 4;
                        else if (std::abs(lp.z - s.height) < 1e-7) slot = 5;
                    }
                    if (slot < 0 || sm.box_face[slot] >= 0) { found = -1; break; }
                    sm.box_face[slot] = pi;
                    ++found;
                }
                if (found == 6) sm.is_simple_box = true;
            } else if (s.kind == SolidKind::Cylinder && scene.spatial.solid_primitives[i].size() == 3 &&
                       s.r0 == s.r1 && s.r0 > 1e-4 && s.height > 1e-4) {
                int pf = -1, pb = -1, pfr = -1;
                const Vec3 back_o = to_world({0, 0, s.height}, s.R) + s.origin;
                for (int pi : scene.spatial.solid_primitives[i]) {
                    const auto& p = scene.primitives[pi];
                    const auto& pm = prim_meta[pi];
                    if (pm.fast_face == FastFaceKind::IsolatedPlaneCircle) {
                        if (norm(p.origin - s.origin) < 1e-9) pf = pi;
                        else if (norm(p.origin - back_o) < 1e-9) pb = pi;
                    } else if (p.kind == GeometryKind::Frustum && norm(p.origin - s.origin) < 1e-9 && p.R.v == s.R.v) {
                        pfr = pi;
                    }
                }
                if (pf >= 0 && pb >= 0 && pfr >= 0) {
                    sm.prim_front = pf;
                    sm.prim_back = pb;
                    sm.prim_frustum = pfr;
                    sm.is_simple_cylinder = true;
                }
            }
        }
        all_isolated_simple = !has_grins && !has_unbounded_solids && !has_unbounded_prims && !scene.solids.empty();
        for (const auto& p : scene.primitives) {
            if (p.solid_slot < 0) { all_isolated_simple = false; break; }
        }
        int max_vol_id = 0;
        for (size_t i = 0; i < scene.solids.size(); ++i) {
            if (scene.solids[i].id > max_vol_id) max_vol_id = scene.solids[i].id;
            if (all_isolated_simple) {
                const auto& sm = solid_meta[i];
                if (!sm.isolated || (!sm.is_simple_lens && !sm.is_simple_box && !sm.is_simple_cylinder))
                    all_isolated_simple = false;
            }
        }
        vol_to_solid.assign(size_t(max_vol_id) + 1, -1);
        for (size_t i = 0; i < scene.solids.size(); ++i) {
            if (scene.solids[i].id >= 0) vol_to_solid[size_t(scene.solids[i].id)] = int(i);
        }

        det_clear_of_solids = !has_unbounded_solids;
        for (size_t i = 0; i < scene.detectors.size() && det_clear_of_solids; ++i) {
            const auto& d = scene.detectors[i];
            const Vec3 hx = to_world({d.width * 0.5, 0.0, 0.0}, d.primitive.R);
            const Vec3 hy = to_world({0.0, d.height * 0.5, 0.0}, d.primitive.R);
            const double rx = std::abs(hx.x) + std::abs(hy.x) + 1e-4;
            const double ry = std::abs(hx.y) + std::abs(hy.y) + 1e-4;
            const double rz = std::abs(hx.z) + std::abs(hy.z) + 1e-4;
            const Vec3 dlo{d.primitive.origin.x - rx, d.primitive.origin.y - ry, d.primitive.origin.z - rz};
            const Vec3 dhi{d.primitive.origin.x + rx, d.primitive.origin.y + ry, d.primitive.origin.z + rz};
            for (const auto& sol : scene.solids) {
                if (!sol.bounds.valid ||
                    !(dhi.x < sol.bounds.low.x || dlo.x > sol.bounds.high.x ||
                      dhi.y < sol.bounds.low.y || dlo.y > sol.bounds.high.y ||
                      dhi.z < sol.bounds.low.z || dlo.z > sol.bounds.high.z)) {
                    det_clear_of_solids = false;
                    break;
                }
            }
        }

        det_meta.resize(scene.detectors.size());
        for (size_t i = 0; i < scene.detectors.size(); ++i) {
            const auto& d = scene.detectors[i];
            FastDetector fd;
            fd.inv_dx = double(d.nx) / d.width;
            fd.inv_dy = double(d.ny) / d.height;
            fd.half_w = d.width * 0.5;
            fd.half_h = d.height * 0.5;
            fd.identity_R = is_identity_mat(d.primitive.R);
            fd.is_rect = d.primitive.aperture_kind == ApertureKind::Rectangle;
            fd.is_circle = d.primitive.aperture_kind == ApertureKind::Circle;
            fd.ap2 = d.primitive.aperture * d.primitive.aperture;
            fd.outward = to_world({0, 0, 1}, d.primitive.R);
            det_meta[i] = fd;
        }

        src_meta.resize(scene.sources.size());
        for (size_t i = 0; i < scene.sources.size(); ++i) {
            const auto& s = scene.sources[i];
            FastSource fs;
            fs.src = &s;
            fs.object = s.object;
            fs.count = s.count;
            fs.seed = s.seed;
            fs.seed_mix = physics::splitmix64(s.seed);
            fs.power = s.power;
            fs.is_sobol = (s.sampling == "sobol");
            auto param = [&](int idx) {
                auto it = s.params.find(idx);
                return it == s.params.end() ? 0.0 : it->second;
            };
            fs.sx = param(6) * s.scale;
            fs.sy = param(7) * s.scale;
            fs.tx = std::tan(param(8) * (physics::PI / 180.0));
            fs.ty = std::tan(param(9) * (physics::PI / 180.0));
            fs.xy_ellipse = (param(10) == 1.0);
            fs.ab_ellipse = (param(11) == 1.0);
            fs.origin = s.origin;
            fs.R = s.R;
            fs.identity_R = is_identity_mat(s.R);
            fs.has_fiber = (s.fiber_na >= 0);
            fs.fiber_na = s.fiber_na;
            fs.fiber_radiance = s.fiber_radiance;
            fs.collimated = (!fs.has_fiber && fs.tx == 0.0 && fs.ty == 0.0);
            if (fs.collimated) {
                fs.fixed_dir = fs.identity_R ? Vec3{0.0, 0.0, 1.0} : to_world({0.0, 0.0, 1.0}, fs.R);
                fs.fixed_coh2 = unpolarized_coherency2(fs.fixed_dir);
            }
            fs.single_wl = (s.wavelengths.size() == 1);
            fs.wl0 = s.wavelengths.empty() ? 0.0 : s.wavelengths[0];
            fs.display_all = (s.count <= 200);
            fs.display_thresh = fs.display_all
                ? 0xFFFFFFFFu
                : uint32_t(std::min(double(uint64_t((double(200) / s.count) * 4294967296.0)), 4294967295.0));

            if (!has_unbounded_solids) {
                Vec3 slo{INF, INF, INF}, shi{-INF, -INF, -INF};
                for (int ix : {-1, 1}) {
                    for (int iy : {-1, 1}) {
                        Vec3 corner = to_world({ix * std::abs(fs.sx), iy * std::abs(fs.sy), 0.0}, s.R) + s.origin;
                        slo.x = std::min(slo.x, corner.x - 1e-6);
                        slo.y = std::min(slo.y, corner.y - 1e-6);
                        slo.z = std::min(slo.z, corner.z - 1e-6);
                        shi.x = std::max(shi.x, corner.x + 1e-6);
                        shi.y = std::max(shi.y, corner.y + 1e-6);
                        shi.z = std::max(shi.z, corner.z + 1e-6);
                    }
                }
                bool overlaps = false;
                for (const auto& sol : scene.solids) {
                    if (!sol.bounds.valid ||
                        !(shi.x < sol.bounds.low.x || slo.x > sol.bounds.high.x ||
                          shi.y < sol.bounds.low.y || slo.y > sol.bounds.high.y ||
                          shi.z < sol.bounds.low.z || slo.z > sol.bounds.high.z)) {
                        overlaps = true;
                        break;
                    }
                }
                fs.ambient_only = !overlaps;
                if (fs.ambient_only && fs.single_wl) {
                    fs.ambient_mat = scene.material(0, fs.wl0);
                }
            }
            src_meta[i] = fs;
        }
    }
};

struct FastState {
    Vec3 position, direction;
    physics::Coherency2 coherency2;
    double flux = 0, wavelength = 0, n = 1, k = 0;
    uint64_t branch_state = 0, branch_increment = 0;
    int leg = 0;
    bool display = false;
};

inline uint32_t pcg32_fast0(uint64_t seed_mix, uint64_t ray_id, uint64_t slot_hash) {
    constexpr uint64_t M = UINT64_C(6364136223846793005);
    const uint64_t inc = (physics::splitmix64(ray_id * UINT64_C(0x9e3779b97f4a7c15) ^ slot_hash) << 1) | 1;
    const uint64_t state = (inc + seed_mix) * M + inc;
    const uint32_t x = uint32_t(((state >> 18) ^ state) >> 27);
    const uint32_t r = uint32_t(state >> 59);
    return (x >> r) | (x << ((-r) & 31));
}

struct SobolCursor {
    uint32_t q[5]{};
    const std::array<std::array<uint32_t, 30>, 5>& dir;
    uint32_t next_id = 0;
    int dims = 5;

    SobolCursor(const std::array<std::array<uint32_t, 30>, 5>& d, uint32_t start_id, int ndims)
        : dir(d), next_id(start_id), dims(ndims) {
        const uint32_t gray = start_id ^ (start_id >> 1);
        for (int a = 0; a < dims; ++a) {
            uint32_t v = 0, g = gray;
            int bit = 0;
            while (g) {
                int tz = __builtin_ctz(g);
                bit += tz;
                v ^= dir[a][bit];
                g >>= (tz + 1);
                bit++;
            }
            q[a] = v;
        }
    }
    inline void advance() {
        next_id++;
        const int bit = __builtin_ctz(next_id);
        for (int a = 0; a < dims; ++a) q[a] ^= dir[a][bit];
    }
};

inline FastState generate_source_fast(const Scene& scene, const FastSource& fs,
                                      const PreparedPhysics& prepared, uint32_t id,
                                      const SobolCursor* sob = nullptr) {
    FastState r;
    const Source& s = *fs.src;
    double d0, d1, d2 = 0.0, d3 = 0.0, d4 = 0.0;
    constexpr double INV_2_30 = 1.0 / 1073741824.0;
    constexpr double INV_2_32 = 1.0 / 4294967296.0;
    if (fs.is_sobol) {
        if (sob) {
            d0 = double(sob->q[0]) * INV_2_30;
            d1 = double(sob->q[1]) * INV_2_30;
            if (!fs.collimated) {
                d2 = double(sob->q[2]) * INV_2_30;
                d3 = double(sob->q[3]) * INV_2_30;
            }
            if (!fs.single_wl) d4 = double(sob->q[4]) * INV_2_30;
        } else {
            const uint32_t gray = id ^ (id >> 1);
            auto sob_dim = [&](int a) -> double {
                uint32_t q = 0, g = gray;
                int bit = 0;
                const auto& dir = scene.sobol[a];
                while (g) {
                    int tz = __builtin_ctz(g);
                    bit += tz;
                    q ^= dir[bit];
                    g >>= (tz + 1);
                    bit++;
                }
                return double(q) * INV_2_30;
            };
            d0 = sob_dim(0); d1 = sob_dim(1);
            if (!fs.collimated) { d2 = sob_dim(2); d3 = sob_dim(3); }
            if (!fs.single_wl) d4 = sob_dim(4);
        }
    } else if (s.sampling == "random") {
        d0 = double(pcg32_fast0(fs.seed_mix, id, 0)) * INV_2_32;
        d1 = double(pcg32_fast0(fs.seed_mix, id, UINT64_C(1) * UINT64_C(0xc2b2ae3d27d4eb4f))) * INV_2_32;
        if (!fs.collimated) {
            d2 = physics::uniform(fs.seed, id, 0, 0, 1);
            d3 = physics::uniform(fs.seed, id, 0, 1, 1);
        }
        if (!fs.single_wl) {
            d4 = double(pcg32_fast0(fs.seed_mix, id, UINT64_C(4) * UINT64_C(0xc2b2ae3d27d4eb4f))) * INV_2_32;
        }
    } else {
        throw std::runtime_error("Unsupported source sampling");
    }

    double x0, y0;
    if (fs.xy_ellipse) {
        const double rad = std::sqrt(d0), ang = (2.0 * physics::PI) * d1;
        double s_ang, c_ang;
#ifdef __APPLE__
        __sincos(ang, &s_ang, &c_ang);
#else
        s_ang = std::sin(ang);
        c_ang = std::cos(ang);
#endif
        x0 = rad * c_ang;
        y0 = rad * s_ang;
    } else {
        x0 = 2.0 * d0 - 1.0;
        y0 = 2.0 * d1 - 1.0;
    }
    const Vec3 local_pos{x0 * fs.sx, y0 * fs.sy, 0.0};
    r.position = fs.identity_R
        ? Vec3{local_pos.x + fs.origin.x, local_pos.y + fs.origin.y, fs.origin.z}
        : (to_world(local_pos, fs.R) + fs.origin);

    if (fs.single_wl) {
        r.wavelength = fs.wl0;
    } else {
        auto at = fs.is_sobol
            ? std::upper_bound(s.cdf.begin(), s.cdf.end(), d4)
            : std::lower_bound(s.cdf.begin(), s.cdf.end(), d4);
        size_t wi = std::min(size_t(at - s.cdf.begin()), s.wavelengths.size() - 1);
        r.wavelength = s.wavelengths[wi];
    }

    const int batch = std::min(16384, fs.count - int(id / 16384) * 16384);
    r.flux = fs.power / batch;
    if (batch != fs.count) r.flux *= double(batch) / fs.count;

    if (fs.ambient_only) {
        if (fs.single_wl) {
            r.n = fs.ambient_mat.n;
            r.k = fs.ambient_mat.k;
        } else {
            const PreparedWave& w = prepared.wave(r.wavelength);
            Constants mat = prepared.material(w, 0);
            r.n = mat.n;
            r.k = mat.k;
        }
    } else {
        const int own = scene.spatial.owner(scene.solids, r.position);
        Constants mat = scene.material_at(own, r.wavelength, r.position);
        r.n = mat.n;
        r.k = mat.k;
    }

    if (fs.collimated) {
        r.direction = fs.fixed_dir;
        r.coherency2 = fs.fixed_coh2;
    } else if (fs.has_fiber) {
        if (r.k != 0.0) throw std::runtime_error("Fiber emission requires a transparent ambient medium");
        auto f = optical_fiber::cone(
            d2, d3, fs.fiber_na, r.n,
            fs.fiber_radiance ? optical_fiber::Launch::UniformRadiance
                              : optical_fiber::Launch::UniformSolidAngle);
        r.direction = fs.identity_R ? Vec3{f.x, f.y, f.z} : to_world({f.x, f.y, f.z}, fs.R);
        r.coherency2 = unpolarized_coherency2(r.direction);
    } else {
        double a0, b0;
        if (fs.ab_ellipse) {
            const double rad = std::sqrt(d2), ang = (2.0 * physics::PI) * d3;
            double s_ang, c_ang;
#ifdef __APPLE__
            __sincos(ang, &s_ang, &c_ang);
#else
            s_ang = std::sin(ang);
            c_ang = std::cos(ang);
#endif
            a0 = rad * c_ang;
            b0 = rad * s_ang;
        } else {
            a0 = 2.0 * d2 - 1.0;
            b0 = 2.0 * d3 - 1.0;
        }
        Vec3 d{a0 * fs.tx, b0 * fs.ty, 1.0};
        const double inv_n = 1.0 / std::sqrt((d.x * d.x + d.y * d.y) + 1.0);
        d.x *= inv_n; d.y *= inv_n; d.z = inv_n;
        r.direction = fs.identity_R ? d : to_world(d, fs.R);
        r.coherency2 = unpolarized_coherency2(r.direction);
    }

    r.display = fs.display_all ||
                pcg32_fast0(fs.seed_mix, id, UINT64_C(11) * UINT64_C(0xc2b2ae3d27d4eb4f)) < fs.display_thresh;
    r.branch_increment =
        (physics::splitmix64(uint64_t(id) * UINT64_C(0x9e3779b97f4a7c15) ^
                             (UINT64_C(5) * UINT64_C(0xc2b2ae3d27d4eb4f))) << 1) | 1;
    r.branch_state = (r.branch_increment + fs.seed_mix) * UINT64_C(6364136223846793005) + r.branch_increment;
    return r;
}

struct FastSlabRay {
    Vec3 origin, dir, inv_dir, err_floor;
    bool all_fast = true;

    explicit FastSlabRay(Vec3 o, Vec3 d) : origin(o), dir(d) {
        for (int a = 0; a < 3; ++a) {
            const double da = d[a];
            const double mag = std::abs(da);
            if (da == 0.0) {
                inv_dir[a] = 0.0;
                err_floor[a] = 0.0;
            } else if (mag >= 0x1p-500 && mag <= 0x1p500) {
                const double v = 1.0 / da;
                inv_dir[a] = v;
                err_floor[a] = std::numeric_limits<double>::min() * (std::abs(v) + 1.0);
            } else {
                all_fast = false;
                inv_dir[a] = 0.0;
                err_floor[a] = 0.0;
            }
        }
    }

    inline bool interval(const Bounds& b, double limit, double& entry) const {
        entry = 0.0;
        if (!b.valid) return true;
        if (!all_fast) {
            PreparedRay pr({origin, dir, true});
            return pr.interval(b, limit, entry);
        }
        double leave = limit;
        for (int a = 0; a < 3; ++a) {
            const double d = dir[a], o = origin[a];
            if (d == 0.0) {
                if (o < b.low[a] || o > b.high[a]) return false;
                continue;
            }
            const double n0 = b.low[a] - o;
            const double n1 = b.high[a] - o;
            const double inv = inv_dir[a];
            const double q0 = (d > 0.0 ? n0 : n1) * inv;
            const double q1 = (d > 0.0 ? n1 : n0) * inv;
            if (!std::isfinite(q0) || !std::isfinite(q1)) {
                PreparedRay pr({origin, dir, true});
                return pr.interval(b, limit, entry);
            }
            const double e0 = 0x1p-48 * std::abs(q0) + err_floor[a];
            const double e1 = 0x1p-48 * std::abs(q1) + err_floor[a];
            entry = std::max(entry, q0 - e0);
            leave = std::min(leave, q1 + e1);
            if (leave < entry) return false;
        }
        return true;
    }
};

inline Hit conic_hit_fast(const Sag& s, Vec3 o, Vec3 d, double limit, double offset,
                          Vec3& out_v, double& out_q) {
    const double c = s.c;
    if (c == 0.0) {
        if (!(std::abs(d.z) > 1e-12)) return {};
        const double t = -o.z / d.z;
        if (!(t > HIT_EPS) || !std::isfinite(t) || t + offset > limit) return {};
        const double vx = o.x + d.x * t, vy = o.y + d.y * t;
        const double q = vx * vx + vy * vy;
        if (q > s.aperture * s.aperture) return {};
        out_v = {vx, vy, 0.0};
        out_q = q;
        Hit h;
        h.t = t;
        h.hit = true;
        h.geometric_normal = {0.0, 0.0, 1.0};
        h.normal = d.z > 0.0 ? Vec3{0.0, 0.0, -1.0} : Vec3{0.0, 0.0, 1.0};
        return h;
    }
    const double kp = 1.0 + s.conic;
    const double a = c * ((d.x * d.x + d.y * d.y) + kp * (d.z * d.z));
    const double b = 2.0 * (c * ((o.x * d.x + o.y * d.y) + kp * o.z * d.z) - d.z);
    const double c0 = c * ((o.x * o.x + o.y * o.y) + kp * (o.z * o.z)) - 2.0 * o.z;
    const double disc = b * b - 4.0 * a * c0;
    if (disc < 0.0) return {};
    const double sd = std::sqrt(std::max(disc, 1e-12));
    const double qv = -0.5 * (b + (b >= 0.0 ? 1.0 : -1.0) * sd);
    const bool aok = std::abs(a) > 1e-30;
    const bool qok = std::abs(qv) > 1e-30;
    const double t1 = qv / (aok ? a : 1.0);
    const double t2 = c0 / (qok ? qv : 1.0);
    const double ap2 = s.aperture * s.aperture;
    const double kpc = kp * c;

    double t = INF;
    Vec3 best_v{};
    double best_q = 0.0;
    auto try_t = [&](double tc, bool ok) {
        if (!ok || !(tc > HIT_EPS) || !std::isfinite(tc) || tc >= t || tc + offset > limit) return;
        const double vx = o.x + d.x * tc;
        const double vy = o.y + d.y * tc;
        const double vz = o.z + d.z * tc;
        const double r2 = vx * vx + vy * vy;
        if (r2 <= ap2 && 1.0 - kpc * vz >= 0.0) {
            t = tc;
            best_v = {vx, vy, vz};
            best_q = r2;
        }
    };
    try_t(t1, aok);
    try_t(t2, qok);
    if (!std::isfinite(t)) return {};

    const double root = std::sqrt(std::max(1.0 - s.b * best_q, 1e-12));
    Vec3 ng;
    if (s.conic == 0.0 && 1.0 - s.b * best_q > 1e-12) {
        ng = {-c * best_v.x, -c * best_v.y, root};
    } else {
        const double inv_r = -c / root;
        ng = {inv_r * best_v.x, inv_r * best_v.y, 1.0};
        const double inv_len = 1.0 / (std::sqrt((ng.x * ng.x + ng.y * ng.y) + 1.0) + 1e-30);
        ng.x *= inv_len;
        ng.y *= inv_len;
        ng.z = inv_len;
    }
    out_v = best_v;
    out_q = best_q;
    Hit h;
    h.t = t;
    h.hit = true;
    h.geometric_normal = ng;
    h.normal = vdot(ng, d) > 0.0 ? Vec3{-ng.x, -ng.y, -ng.z} : ng;
    return h;
}

inline Hit frustum_hit_fast(const Primitive& p, const FastPrimitiveMeta& pm,
                            Vec3 o, Vec3 d, double limit, double offset) {
    if (pm.frustum_cyl) {
        const double a = d.x * d.x + d.y * d.y;
        if (a < 1e-14) return {};
        const double b = 2.0 * (o.x * d.x + o.y * d.y);
        const double c = o.x * o.x + o.y * o.y - p.r_front * p.r_front;
        const double disc = b * b - 4.0 * a * c;
        if (disc < 0.0) return {};
        const double sd = std::sqrt(disc);
        const double inv = 1.0 / (2.0 * a + 1e-30);
        const double t1 = (-b - sd) * inv;
        const double t2 = (-b + sd) * inv;
        double t = INF;
        if (t2 > HIT_EPS && t2 + offset <= limit) {
            const double z = o.z + t2 * d.z;
            if (z >= p.z_front - HIT_EPS && z <= p.z_back + HIT_EPS) t = t2;
        }
        if (t1 > HIT_EPS && t1 + offset <= limit) {
            const double z = o.z + t1 * d.z;
            if (z >= p.z_front - HIT_EPS && z <= p.z_back + HIT_EPS) t = t1;
        }
        if (!std::isfinite(t)) return {};
        const Vec3 v = {o.x + d.x * t, o.y + d.y * t, o.z + d.z * t};
        const double inv_n = 1.0 / std::sqrt(v.x * v.x + v.y * v.y + 1e-30);
        const Vec3 ng{v.x * inv_n, v.y * inv_n, 0.0};
        Hit h;
        h.t = t;
        h.hit = true;
        h.geometric_normal = ng;
        h.normal = vdot(ng, d) > 0.0 ? Vec3{-ng.x, -ng.y, -ng.z} : ng;
        return h;
    }
    const double h_len = p.z_back - p.z_front;
    if (std::abs(h_len) < 1e-15) return {};
    const double slope = pm.frustum_slope;
    const double rz = p.r_front + slope * (o.z - p.z_front);
    const double rv = slope * d.z;
    const double a = d.x * d.x + d.y * d.y - rv * rv;
    const double b = 2.0 * (o.x * d.x + o.y * d.y - rz * rv);
    const double c = o.x * o.x + o.y * o.y - rz * rz;
    const double disc = b * b - 4.0 * a * c;
    if (disc < 0.0) return {};
    const double sd = std::sqrt(disc);
    const bool small = std::abs(a) < 1e-14;
    const double lin = std::abs(b) > 1e-14 ? -c / (b + 1e-30) : INF;
    const double inv = small ? 0.0 : 1.0 / (2.0 * a + 1e-30);
    const double t1 = (-b - sd) * inv, t2 = (-b + sd) * inv;
    auto valid = [&](double t) {
        const double z = o.z + t * d.z;
        return t > HIT_EPS && t + offset <= limit && z >= p.z_front - HIT_EPS && z <= p.z_back + HIT_EPS;
    };
    double t = INF;
    if (valid(t2)) t = t2;
    if (valid(t1)) t = t1;
    if (small && valid(lin)) t = lin;
    if (!std::isfinite(t)) return {};
    const Vec3 v = {o.x + d.x * t, o.y + d.y * t, o.z + d.z * t};
    const double rh = p.r_front + slope * (v.z - p.z_front);
    Vec3 ng{v.x, v.y, -rh * slope};
    const double inv_n = 1.0 / std::sqrt(vdot(ng, ng) + 1e-30);
    ng.x *= inv_n; ng.y *= inv_n; ng.z *= inv_n;
    Hit h;
    h.t = t;
    h.hit = true;
    h.geometric_normal = ng;
    h.normal = vdot(ng, d) > 0.0 ? Vec3{-ng.x, -ng.y, -ng.z} : ng;
    return h;
}

inline Hit sphere_hit_fast(const Primitive& p, Vec3 o, Vec3 d, double limit, double offset) {
    const double b = 2.0 * ((o.x * d.x + o.y * d.y) + o.z * d.z);
    const double c = (o.x * o.x + o.y * o.y) + o.z * o.z - p.radius * p.radius;
    const double disc = b * b - 4.0 * c;
    if (disc < 0.0) return {};
    const double sq = std::sqrt(std::max(disc, 1e-12));
    const double t1 = (-b - sq) * 0.5;
    const double t2 = (-b + sq) * 0.5;
    const double t = t1 > HIT_EPS ? t1 : (t2 > HIT_EPS ? t2 : INF);
    if (!std::isfinite(t) || t + offset > limit) return {};
    const Vec3 v{o.x + d.x * t, o.y + d.y * t, o.z + d.z * t};
    if (std::isfinite(p.aperture) && std::sqrt(v.x * v.x + v.y * v.y) > p.aperture) return {};
    const double inv_n = -1.0 / std::sqrt(vdot(v, v));
    const Vec3 ng{v.x * inv_n, v.y * inv_n, v.z * inv_n};
    Hit h;
    h.t = t;
    h.hit = true;
    h.geometric_normal = ng;
    h.normal = vdot(ng, d) > 0.0 ? Vec3{-ng.x, -ng.y, -ng.z} : ng;
    return h;
}

inline double intersect_detector_fast(const Detector& det, const FastDetector& fd,
                                      Vec3 origin, Vec3 dir, double limit) {
    const Primitive& p = det.primitive;
    double dz, oz, vx, vy;
    if (fd.identity_R) {
        dz = dir.z;
        if (!(std::abs(dz) > 1e-12)) return INF;
        oz = origin.z - p.origin.z;
        const double t = -oz / dz;
        if (!(t > HIT_EPS) || !std::isfinite(t) || t >= limit) return INF;
        vx = (origin.x - p.origin.x) + dir.x * t;
        vy = (origin.y - p.origin.y) + dir.y * t;
        if (fd.is_rect) return (std::abs(vx) <= fd.half_w && std::abs(vy) <= fd.half_h) ? t : INF;
        if (fd.is_circle) return (vx * vx + vy * vy <= fd.ap2) ? t : INF;
        Hit h = intersect(p, {origin, dir, true});
        return h.hit ? h.t : INF;
    }
    dz = (dir.x * p.R(0, 2) + dir.y * p.R(1, 2)) + dir.z * p.R(2, 2);
    if (!(std::abs(dz) > 1e-12)) return INF;
    const Vec3 v = vsub(origin, p.origin);
    oz = (v.x * p.R(0, 2) + v.y * p.R(1, 2)) + v.z * p.R(2, 2);
    const double t = -oz / dz;
    if (!(t > HIT_EPS) || !std::isfinite(t) || t >= limit) return INF;
    const double ox = (v.x * p.R(0, 0) + v.y * p.R(1, 0)) + v.z * p.R(2, 0);
    const double oy = (v.x * p.R(0, 1) + v.y * p.R(1, 1)) + v.z * p.R(2, 1);
    const double dx = (dir.x * p.R(0, 0) + dir.y * p.R(1, 0)) + dir.z * p.R(2, 0);
    const double dy = (dir.x * p.R(0, 1) + dir.y * p.R(1, 1)) + dir.z * p.R(2, 1);
    vx = ox + dx * t;
    vy = oy + dy * t;
    if (fd.is_rect) return (std::abs(vx) <= fd.half_w && std::abs(vy) <= fd.half_h) ? t : INF;
    if (fd.is_circle) return (vx * vx + vy * vy <= fd.ap2) ? t : INF;
    Hit h = intersect(p, {origin, dir, true});
    return h.hit ? h.t : INF;
}

inline void record_detector_fast(Detector& det, const FastDetector& fd, Vec3 world, double flux) {
    const Vec3 rel = vsub(world, det.primitive.origin);
    const Vec3 p = fd.identity_R ? rel : to_local(rel, det.primitive.R);
    det.hits++;
    if (!det.bilinear) {
        const int x = std::clamp(int(std::upper_bound(det.xedges.begin(), det.xedges.end(), p.x) - det.xedges.begin()) - 1, 0, det.nx - 1);
        const int y = std::clamp(int(std::upper_bound(det.yedges.begin(), det.yedges.end(), p.y) - det.yedges.begin()) - 1, 0, det.ny - 1);
        det.add(y * det.nx + x, flux);
        return;
    }
    const double px = (p.x + fd.half_w) * fd.inv_dx - 0.5;
    const double py = (p.y + fd.half_h) * fd.inv_dy - 0.5;
    const int x0 = int(std::floor(px));
    const int y0 = int(std::floor(py));
    const double wx = px - x0, wy = py - y0;
    const double omx = 1.0 - wx, omy = 1.0 - wy;
    if (x0 >= 0 && x0 + 1 < det.nx && y0 >= 0 && y0 + 1 < det.ny) {
        double* __restrict__ g = det.grid.data();
        auto add_pos = [&](int idx, double f) {
            if (f > 0.0) {
                if (g[idx] == 0.0) det.touched.push_back(idx);
                g[idx] += f;
            }
        };
        const int row0 = y0 * det.nx + x0;
        const int row1 = row0 + det.nx;
        const double f0 = flux * omx, f1 = flux * wx;
        add_pos(row0,     f0 * omy);
        add_pos(row0 + 1, f1 * omy);
        add_pos(row1,     f0 * wy);
        add_pos(row1 + 1, f1 * wy);
        return;
    }
    for (int y = 0; y < 2; y++) {
        const int iy = std::clamp(y0 + y, 0, det.ny - 1);
        const double w_y = y ? wy : omy;
        for (int x = 0; x < 2; x++) {
            const int ix = std::clamp(x0 + x, 0, det.nx - 1);
            det.add(iy * det.nx + ix, (flux * (x ? wx : omx)) * w_y);
        }
    }
}

inline physics::Error bare_transport2_fast(
    Vec3 direction, Vec3 normal, double n1, double n2,
    double dn, double ci,
    physics::Coherency2& C, double flux, double u,
    physics::Transport& out) {
    if (!std::isfinite(n1 + n2 + ci) || n1 <= 0.0 || n2 <= 0.0 || ci < 0.0 || ci > 1.0)
        return physics::Error::InvalidInput;
    const double eta = n1 / n2;
    const double one_minus_ci2 = std::max(0.0, 1.0 - ci * ci);
    const double sin2 = eta * eta * one_minus_ci2;
    if (sin2 > 1.0 || std::abs(n1 - n2) < 1e-14) {
        physics::Amplitudes amp;
        physics::Error e = physics::bare_amplitudes(n1, n2, ci, amp);
        if (e != physics::Error::Ok) return e;
        return physics::transport2(direction, normal, n1, n2, C, amp, flux, u, false, out);
    }
    const double ct = std::sqrt(1.0 - sin2);
    const double n1ci = n1 * ci, n2ct = n2 * ct;
    const double n2ci = n2 * ci, n1ct = n1 * ct;
    const double rs = (n1ci - n2ct) / (n1ci + n2ct);
    const double rp = (n2ci - n1ct) / (n2ci + n1ct);
    const double Rs = rs * rs;
    const double Rp = rp * rp;
    const double Ts = std::max(0.0, 1.0 - Rs);
    const double Tp = std::max(0.0, 1.0 - Rp);
    if (!std::isfinite(Rs) || !std::isfinite(Rp) || !std::isfinite(flux) || flux < 0.0 || u < 0.0 || u >= 1.0)
        return physics::Error::NonPassive;

    const physics::Basis basis = physics::transverse_basis(direction, normal);
    double ss, pp;
    physics::Z sp;
    if (C.sp.real() == 0.0 && C.sp.imag() == 0.0 && C.ss == 0.5 && C.pp == 0.5) {
        ss = 0.5;
        pp = 0.5;
        sp = {0.0, 0.0};
    } else {
        physics::rotate2(C, basis, ss, pp, sp);
    }
    const double pR = std::clamp(ss * Rs + pp * Rp, 0.0, 1.0);
    const double pT = std::clamp(ss * Ts + pp * Tp, 0.0, 1.0);
    const bool reflected = (u < pR);
    const double selected = reflected ? pR : pT;
    if (reflected) {
        out.direction = physics::plus(direction, physics::scale(normal, -2.0 * dn));
    } else {
        const Vec3 nf = physics::scale(normal, dn < 0.0 ? 1.0 : -1.0);
        Vec3 dt = physics::plus(physics::scale(direction, eta), physics::scale(nf, eta * ci - ct));
        out.direction = physics::scale(dt, 1.0 / std::max(physics::v_norm(dt), 1e-300));
    }
    out.alive = selected > 1e-300;
    out.reflected = reflected;
    out.flux = flux;
    out.surface_absorbed = 0.0;
    out.pR = pR;
    out.pT = pT;
    C.s = basis.s;
    C.p = physics::v_cross(basis.s, out.direction);
    if (out.alive) {
        const double inv_sel = 1.0 / selected;
        if (reflected) {
            C.ss = ss * Rs * inv_sel;
            C.pp = pp * Rp * inv_sel;
            C.sp = (sp.real() == 0.0 && sp.imag() == 0.0) ? physics::Z{0.0, 0.0} : (sp * (rs * rp * inv_sel));
        } else {
            C.ss = ss * Ts * inv_sel;
            C.pp = pp * Tp * inv_sel;
            C.sp = (sp.real() == 0.0 && sp.imag() == 0.0) ? physics::Z{0.0, 0.0} : (sp * (std::sqrt(Ts) * std::sqrt(Tp) * inv_sel));
        }
    } else {
        C.ss = 0.0;
        C.pp = 0.0;
        C.sp = {0.0, 0.0};
    }
    return physics::Error::Ok;
}

template <class RecordFn, class GeneralFn>
inline void intersect_simple_lens(
    const std::vector<Primitive>& primitives,
    const std::vector<Solid>& solids, const FastSceneData& fast,
    int solid_slot, const Ray& ray,
    double& minimum, double& limit_bound,
    RecordFn&& record_hit, GeneralFn&& resolve_general) {
    const auto& s = solids[solid_slot];
    const auto& sm = fast.solid_meta[solid_slot];
    const Vec3 rel = vsub(ray.origin, s.origin);
    const Vec3 lo = sm.identity_R ? rel : to_local(rel, s.R);
    const Vec3 ld = sm.identity_R ? ray.direction : to_local(ray.direction, s.R);

    auto test_face = [&](int ordinal, Vec3 fo, bool is_front) {
        const auto& p = primitives[ordinal];
        const auto& pm = fast.prim_meta[ordinal];
        if (std::isfinite(limit_bound)) {
            const double z0 = fo.z;
            const double z1 = fo.z + ld.z * limit_bound;
            const double zlo = std::min(z0, z1), zhi = std::max(z0, z1);
            if (zhi < p.sag.zmin - 1e-9 || zlo > p.sag.zmax + 1e-9) return;
        }
        Vec3 lv{};
        double lq = 0.0;
        Hit h = conic_hit_fast(p.sag, fo, ld, limit_bound, 0.0, lv, lq);
        if (!h.hit) return;
        const double dn_local = vdot(ld, h.geometric_normal);
        if (lq < pm.safe_r2 && std::abs(dn_local) > 1e-3) {
            if (!sm.identity_R) {
                h.normal = to_world(h.normal, p.R);
                h.geometric_normal = to_world(h.geometric_normal, p.R);
            }
            h.primitive = p.id;
            h.object = p.volume;
            const bool entering = is_front ? (dn_local > 0.0) : (dn_local < 0.0);
            h.before = entering ? 0 : p.volume;
            h.after = entering ? p.volume : 0;
            record_hit(ordinal, h);
            return;
        }
        resolve_general(ordinal);
    };

    if (ld.z >= 0.0) {
        test_face(sm.prim_front, lo, true);
        test_face(sm.prim_back, {lo.x, lo.y, lo.z - s.thickness}, false);
    } else {
        test_face(sm.prim_back, {lo.x, lo.y, lo.z - s.thickness}, false);
        test_face(sm.prim_front, lo, true);
    }

    const int fi = sm.prim_frustum;
    const auto& pf = primitives[fi];
    const auto& pmf = fast.prim_meta[fi];
    if (std::isfinite(limit_bound)) {
        const double rmin = std::min(pf.r_front, pf.r_back);
        const double rmin2 = rmin * rmin;
        if (lo.x * lo.x + lo.y * lo.y < rmin2) {
            const double ex = lo.x + ld.x * limit_bound;
            const double ey = lo.y + ld.y * limit_bound;
            if (ex * ex + ey * ey < rmin2) return;
        }
    }
    Hit fh = frustum_hit_fast(pf, pmf, lo, ld, limit_bound, 0.0);
    if (fh.hit) resolve_general(fi);
}

// Fast 1-transform 3-slab intersection for an isolated Box solid (e.g. tilted dichroic!).
template <class RecordFn, class GeneralFn>
inline void intersect_simple_box(
    const std::vector<Primitive>& primitives,
    const std::vector<Solid>& solids, const FastSceneData& fast,
    int solid_slot, const Ray& ray,
    double& minimum, double& limit_bound,
    RecordFn&& record_hit, GeneralFn&& resolve_general) {
    const auto& s = solids[solid_slot];
    const auto& sm = fast.solid_meta[solid_slot];
    const Vec3 rel = vsub(ray.origin, s.origin);
    const Vec3 lo = sm.identity_R ? rel : to_local(rel, s.R);
    const Vec3 ld = sm.identity_R ? ray.direction : to_local(ray.direction, s.R);

    double tmin = -INF, tmax = INF;
    int fmin = -1, fmax = -1;
    auto slab = [&](double o, double d, double a, double b, int fa, int fb) -> bool {
        if (std::abs(d) <= 1e-12) return (o >= a - 1e-5 && o <= b + 1e-5);
        const double inv = 1.0 / d;
        double t0 = (a - o) * inv, t1 = (b - o) * inv;
        int f0 = fa, f1 = fb;
        if (t0 > t1) { std::swap(t0, t1); std::swap(f0, f1); }
        if (t0 > tmin) { tmin = t0; fmin = f0; }
        if (t1 < tmax) { tmax = t1; fmax = f1; }
        return tmin <= tmax + 1e-5;
    };
    if (!slab(lo.x, ld.x, -s.half_x, s.half_x, 0, 1)) return;
    if (!slab(lo.y, ld.y, -s.half_y, s.half_y, 2, 3)) return;
    if (!slab(lo.z, ld.z, 0.0, s.height, 4, 5)) return;
    if (tmax <= HIT_EPS || tmin > limit_bound) return;

    const bool entering = (tmin > HIT_EPS);
    const double t = entering ? tmin : tmax;
    const int face = entering ? fmin : fmax;
    if (face < 0 || !(t > HIT_EPS) || !std::isfinite(t) || t > limit_bound) return;

    const double px = lo.x + ld.x * t, py = lo.y + ld.y * t, pz = lo.z + ld.z * t;
    const double margin = 1e-5;
    bool safe = false;
    double d_axis = 0.0;
    if (face <= 1) {
        safe = (std::abs(py) < s.half_y - margin && pz > margin && pz < s.height - margin);
        d_axis = ld.x;
    } else if (face <= 3) {
        safe = (std::abs(px) < s.half_x - margin && pz > margin && pz < s.height - margin);
        d_axis = ld.y;
    } else {
        safe = (std::abs(px) < s.half_x - margin && std::abs(py) < s.half_y - margin);
        d_axis = ld.z;
    }
    const int ordinal = sm.box_face[face];
    if (safe && std::abs(d_axis) > 1e-3) {
        const auto& p = primitives[ordinal];
        const auto& pm = fast.prim_meta[ordinal];
        const double dz = vdot(ray.direction, pm.plane_n);
        Hit h;
        h.t = t;
        h.hit = true;
        h.geometric_normal = pm.plane_n;
        h.normal = dz > 0.0 ? Vec3{-pm.plane_n.x, -pm.plane_n.y, -pm.plane_n.z} : pm.plane_n;
        h.primitive = p.id;
        h.object = p.volume;
        const bool ent = (dz * pm.inward_sign > 0.0);
        h.before = ent ? 0 : p.volume;
        h.after = ent ? p.volume : 0;
        record_hit(ordinal, h);
        return;
    }
    for (int f = 0; f < 6; f++) resolve_general(sm.box_face[f]);
}

// Fast 1-transform intersection for an isolated Cylinder solid (e.g. edge filter!).
template <class RecordFn, class GeneralFn>
inline void intersect_simple_cylinder(
    const std::vector<Primitive>& primitives,
    const std::vector<Solid>& solids, const FastSceneData& fast,
    int solid_slot, const Ray& ray,
    double& minimum, double& limit_bound,
    RecordFn&& record_hit, GeneralFn&& resolve_general) {
    const auto& s = solids[solid_slot];
    const auto& sm = fast.solid_meta[solid_slot];
    const Vec3 rel = vsub(ray.origin, s.origin);
    const Vec3 lo = sm.identity_R ? rel : to_local(rel, s.R);
    const Vec3 ld = sm.identity_R ? ray.direction : to_local(ray.direction, s.R);

    auto test_cap = [&](int ordinal, double z_plane) {
        if (!(std::abs(ld.z) > 1e-12)) return;
        const double t = (z_plane - lo.z) / ld.z;
        if (!(t > HIT_EPS) || !std::isfinite(t) || t > limit_bound) return;
        const double vx = lo.x + ld.x * t, vy = lo.y + ld.y * t;
        const double r2 = vx * vx + vy * vy;
        const auto& pm = fast.prim_meta[ordinal];
        if (r2 > pm.outer_r2) return;
        if (r2 < pm.safe_r2 && std::abs(ld.z) > 1e-3) {
            const auto& p = primitives[ordinal];
            const double dz = pm.identity_R ? ray.direction.z : vdot(ray.direction, pm.plane_n);
            Hit h;
            h.t = t;
            h.hit = true;
            h.geometric_normal = pm.plane_n;
            h.normal = dz > 0.0 ? Vec3{-pm.plane_n.x, -pm.plane_n.y, -pm.plane_n.z} : pm.plane_n;
            h.primitive = p.id;
            h.object = p.volume;
            const bool ent = (dz * pm.inward_sign > 0.0);
            h.before = ent ? 0 : p.volume;
            h.after = ent ? p.volume : 0;
            record_hit(ordinal, h);
            return;
        }
        resolve_general(ordinal);
    };

    if (ld.z >= 0.0) {
        test_cap(sm.prim_front, 0.0);
        test_cap(sm.prim_back, s.height);
    } else {
        test_cap(sm.prim_back, s.height);
        test_cap(sm.prim_front, 0.0);
    }

    const int fi = sm.prim_frustum;
    if (std::isfinite(limit_bound)) {
        const double r2 = s.r0 * s.r0;
        if (lo.x * lo.x + lo.y * lo.y < r2) {
            const double ex = lo.x + ld.x * limit_bound;
            const double ey = lo.y + ld.y * limit_bound;
            if (ex * ex + ey * ey < r2) return;
        }
    }
    Hit fh = frustum_hit_fast(primitives[fi], fast.prim_meta[fi], lo, ld, limit_bound, 0.0);
    if (fh.hit) resolve_general(fi);
}

inline double fast_limit_up(double x) {
    if (!std::isfinite(x)) return x;
    if (x <= 0.0) return round_out(x, true);
    uint64_t u;
    std::memcpy(&u, &x, sizeof(u));
    ++u;
    std::memcpy(&x, &u, sizeof(x));
    return x;
}

inline Hit intersect_isolated_solid_fast(SpatialIndex& spatial, const std::vector<Primitive>& primitives,
                                         const std::vector<Solid>& solids, const FastSceneData& fast,
                                         int solid_slot, const Ray& ray, double max_t = INF) {
    if (!ray.alive) return {};
    double minimum = max_t;
    const double tie_margin = double(primitives.size() + 1) * 1e-10;
    double limit_bound = std::isfinite(max_t) ? fast_limit_up(max_t + tie_margin) : INF;
    Hit best;
    auto record_best = [&](int, const Hit& current) {
        if (current.t < minimum) {
            minimum = current.t;
            limit_bound = fast_limit_up(minimum + tie_margin);
            best = current;
        }
    };
    auto resolve_gen = [&](int ordinal) {
        const auto& p = primitives[ordinal];
        double offset = 0.0;
        for (int step = 0; step < 64; step++) {
            Hit h = optical::intersect_limited(p, {ray.origin + ray.direction * offset, ray.direction, true}, limit_bound, offset);
            if (!h.hit) return;
            const double absolute = h.t + offset;
            if (absolute > limit_bound) return;
            Vec3 point = ray.origin + ray.direction * absolute;
            auto media = spatial.owners4(
                solids,
                {point - ray.direction * 1e-7, point + ray.direction * 1e-7,
                 point - ray.direction * 1.25e-8, point + ray.direction * 1.25e-8},
                p.solid_slot);
            auto resolved = resolve_boundary_media(
                solids, p, point, ray.direction, h.geometric_normal, media,
                [&](const auto& points) { return spatial.owners4(solids, points, p.solid_slot); });
            const int a = resolved[0], b = resolved[1];
            if (a != b && (a == p.volume || b == p.volume)) {
                h.t = absolute;
                h.before = a;
                h.after = b;
                record_best(ordinal, h);
                return;
            }
            offset = absolute + 1e-8;
        }
        throw std::runtime_error("Too many hidden boundary crossings resolving nested solids");
    };
    const auto& sm = fast.solid_meta[solid_slot];
    if (sm.is_simple_lens)
        intersect_simple_lens(primitives, solids, fast, solid_slot, ray, minimum, limit_bound, record_best, resolve_gen);
    else if (sm.is_simple_box)
        intersect_simple_box(primitives, solids, fast, solid_slot, ray, minimum, limit_bound, record_best, resolve_gen);
    else
        intersect_simple_cylinder(primitives, solids, fast, solid_slot, ray, minimum, limit_bound, record_best, resolve_gen);
    return best;
}

inline Hit intersect_scene_fast(SpatialIndex& spatial, const std::vector<Primitive>& primitives,
                                const std::vector<Solid>& solids, const FastSceneData& fast,
                                const Ray& ray, double max_t = INF) {
    if (!ray.alive) return {};

    // Fast 1-cycle directional bounds reject for single isolated simple lens.
    if (fast.single_solid >= 0 && fast.solid_meta[fast.single_solid].is_simple_lens) {
        const auto& s = solids[fast.single_solid];
        const auto& b = s.bounds;
        if ((ray.direction.z >= 0.0 && ray.origin.z > b.high.z) ||
            (ray.direction.z <= 0.0 && ray.origin.z < b.low.z) ||
            (ray.direction.x >= 0.0 && ray.origin.x > b.high.x) ||
            (ray.direction.x <= 0.0 && ray.origin.x < b.low.x) ||
            (ray.direction.y >= 0.0 && ray.origin.y > b.high.y) ||
            (ray.direction.y <= 0.0 && ray.origin.y < b.low.y)) {
            return {};
        }
    }

    // Ultra-fast zero-stamp path when every solid is an isolated simple Lens/Box/Cylinder!
    if (fast.all_isolated_simple) {
        double minimum = max_t;
        const double tie_margin = double(primitives.size() + 1) * 1e-10;
        double limit_bound = std::isfinite(max_t) ? fast_limit_up(max_t + tie_margin) : INF;
        Hit best;
        auto record_best = [&](int, const Hit& current) {
            if (current.t < minimum) {
                minimum = current.t;
                limit_bound = fast_limit_up(minimum + tie_margin);
                best = current;
            }
        };
        auto resolve_gen = [&](int ordinal) {
            const auto& p = primitives[ordinal];
            double offset = 0.0;
            for (int step = 0; step < 64; step++) {
                Hit h = optical::intersect_limited(p, {ray.origin + ray.direction * offset, ray.direction, true}, limit_bound, offset);
                if (!h.hit) return;
                const double absolute = h.t + offset;
                if (absolute > limit_bound) return;
                Vec3 point = ray.origin + ray.direction * absolute;
                auto media = spatial.owners4(
                    solids,
                    {point - ray.direction * 1e-7, point + ray.direction * 1e-7,
                     point - ray.direction * 1.25e-8, point + ray.direction * 1.25e-8},
                    p.solid_slot);
                auto resolved = resolve_boundary_media(
                    solids, p, point, ray.direction, h.geometric_normal, media,
                    [&](const auto& points) { return spatial.owners4(solids, points, p.solid_slot); });
                const int a = resolved[0], b = resolved[1];
                if (a != b && (a == p.volume || b == p.volume)) {
                    h.t = absolute;
                    h.before = a;
                    h.after = b;
                    record_best(ordinal, h);
                    return;
                }
                offset = absolute + 1e-8;
            }
            throw std::runtime_error("Too many hidden boundary crossings resolving nested solids");
        };
        if (fast.single_solid >= 0 && fast.solid_meta[fast.single_solid].is_simple_lens) {
            intersect_simple_lens(primitives, solids, fast, fast.single_solid, ray,
                                  minimum, limit_bound, record_best, resolve_gen);
            return best;
        }
        const FastSlabRay slab(ray.origin, ray.direction);
        if (solids.size() <= 4) {
            int ord[4];
            double nr[4];
            int cnt = 0;
            for (int i = 0; i < int(solids.size()); ++i) {
                double t_near;
                if (slab.interval(solids[i].bounds, limit_bound, t_near)) {
                    int pos = cnt++;
                    while (pos > 0 && t_near < nr[pos - 1]) {
                        nr[pos] = nr[pos - 1];
                        ord[pos] = ord[pos - 1];
                        --pos;
                    }
                    nr[pos] = t_near;
                    ord[pos] = i;
                }
            }
            for (int k = 0; k < cnt; ++k) {
                if (nr[k] > limit_bound) break;
                const int si = ord[k];
                const auto& sm = fast.solid_meta[si];
                if (sm.is_simple_lens)
                    intersect_simple_lens(primitives, solids, fast, si, ray,
                                          minimum, limit_bound, record_best, resolve_gen);
                else if (sm.is_simple_box)
                    intersect_simple_box(primitives, solids, fast, si, ray,
                                         minimum, limit_bound, record_best, resolve_gen);
                else
                    intersect_simple_cylinder(primitives, solids, fast, si, ray,
                                              minimum, limit_bound, record_best, resolve_gen);
            }
            return best;
        }
        if (!spatial.nodes.empty()) {
            struct Entry { int node; double near; };
            Entry todo[128];
            size_t top = 0;
            double root;
            if (slab.interval(spatial.nodes[0].bounds, limit_bound, root)) todo[top++] = {0, root};
            while (top) {
                const Entry entry = todo[--top];
                if (entry.near > limit_bound) continue;
                const auto& n = spatial.nodes[entry.node];
                if (n.solid >= 0) {
                    const auto& sm = fast.solid_meta[n.solid];
                    if (sm.is_simple_lens)
                        intersect_simple_lens(primitives, solids, fast, n.solid, ray,
                                              minimum, limit_bound, record_best, resolve_gen);
                    else if (sm.is_simple_box)
                        intersect_simple_box(primitives, solids, fast, n.solid, ray,
                                             minimum, limit_bound, record_best, resolve_gen);
                    else
                        intersect_simple_cylinder(primitives, solids, fast, n.solid, ray,
                                                  minimum, limit_bound, record_best, resolve_gen);
                } else {
                    double l, r;
                    const bool left = slab.interval(spatial.nodes[n.left].bounds, limit_bound, l);
                    const bool right = slab.interval(spatial.nodes[n.right].bounds, limit_bound, r);
                    if (left && right) {
                        if (l < r) { todo[top++] = {n.right, r}; todo[top++] = {n.left, l}; }
                        else { todo[top++] = {n.left, l}; todo[top++] = {n.right, r}; }
                    } else if (left) todo[top++] = {n.left, l};
                    else if (right) todo[top++] = {n.right, r};
                }
            }
        }
        return best;
    }

    spatial.generation++;
    if (spatial.generation == 0) {
        std::fill(spatial.stamps.begin(), spatial.stamps.end(), 0);
        spatial.generation = 1;
    }
    const uint64_t gen = spatial.generation;
    double minimum = max_t;
    const double tie_margin = double(primitives.size() + 1) * 1e-10;
    double limit_bound = std::isfinite(max_t) ? round_out(max_t + tie_margin, true) : INF;

    int touched_buf[64];
    int touched_count = 0;
    bool overflow_touched = false;

    auto record_hit = [&](int ordinal, const Hit& current) {
        if (current.t < minimum) {
            minimum = current.t;
            limit_bound = round_out(minimum + tie_margin, true);
        }
        spatial.scratch[ordinal] = current;
        if (spatial.stamps[ordinal] != gen) {
            spatial.stamps[ordinal] = gen;
            if (touched_count < 64) touched_buf[touched_count++] = ordinal;
            else overflow_touched = true;
        }
    };

    auto resolve_general = [&](int ordinal) {
        const auto& p = primitives[ordinal];
        Hit current;
        double offset = 0.0;
        bool finished = false;
        for (int step = 0; step < 64; step++) {
            Hit h = optical::intersect_limited(p, {ray.origin + ray.direction * offset, ray.direction, true}, limit_bound, offset);
            if (!h.hit) { finished = true; break; }
            const double absolute = h.t + offset;
            if (absolute > limit_bound) { finished = true; break; }
            if (p.volume < 0) { current = h; finished = true; break; }
            Vec3 point = ray.origin + ray.direction * absolute;
            auto media = spatial.owners4(
                solids,
                {point - ray.direction * 1e-7, point + ray.direction * 1e-7,
                 point - ray.direction * 1.25e-8, point + ray.direction * 1.25e-8},
                p.solid_slot);
            auto resolved = resolve_boundary_media(
                solids, p, point, ray.direction, h.geometric_normal, media,
                [&](const auto& points) { return spatial.owners4(solids, points, p.solid_slot); });
            const int a = resolved[0], b = resolved[1];
            if (a != b && (a == p.volume || b == p.volume)) {
                h.t = absolute;
                h.before = a;
                h.after = b;
                current = h;
                finished = true;
                break;
            }
            offset = absolute + 1e-8;
        }
        if (!finished) throw std::runtime_error("Too many hidden boundary crossings resolving nested solids");
        if (current.hit) record_hit(ordinal, current);
    };

    auto resolve = [&](int ordinal) {
        const auto& p = primitives[ordinal];
        const auto& pm = fast.prim_meta[ordinal];
        if (pm.fast_face == FastFaceKind::LensFront || pm.fast_face == FastFaceKind::LensBack) {
            const Vec3 rel = vsub(ray.origin, p.origin);
            const Vec3 lo = pm.identity_R ? rel : to_local(rel, p.R);
            const Vec3 ld = pm.identity_R ? ray.direction : to_local(ray.direction, p.R);
            Vec3 lv{};
            double lq = 0.0;
            Hit h = conic_hit_fast(p.sag, lo, ld, limit_bound, 0.0, lv, lq);
            if (!h.hit) return;
            const double dn_local = vdot(ld, h.geometric_normal);
            if (lq < pm.safe_r2 && std::abs(dn_local) > 1e-3) {
                if (!pm.identity_R) {
                    h.normal = to_world(h.normal, p.R);
                    h.geometric_normal = to_world(h.geometric_normal, p.R);
                }
                h.primitive = p.id;
                h.object = p.volume;
                const bool entering = (pm.fast_face == FastFaceKind::LensFront) ? (dn_local > 0.0) : (dn_local < 0.0);
                h.before = entering ? 0 : p.volume;
                h.after = entering ? p.volume : 0;
                record_hit(ordinal, h);
                return;
            }
            resolve_general(ordinal);
            return;
        }
        if (pm.fast_face == FastFaceKind::SphereFull) {
            const Vec3 rel = vsub(ray.origin, p.origin);
            const Vec3 lo = pm.identity_R ? rel : to_local(rel, p.R);
            const Vec3 ld = pm.identity_R ? ray.direction : to_local(ray.direction, p.R);
            Hit h = sphere_hit_fast(p, lo, ld, limit_bound, 0.0);
            if (!h.hit) return;
            const double dn_local = vdot(ld, h.geometric_normal);
            if (std::abs(dn_local) > 1e-3) {
                if (!pm.identity_R) {
                    h.normal = to_world(h.normal, p.R);
                    h.geometric_normal = to_world(h.geometric_normal, p.R);
                }
                h.primitive = p.id;
                h.object = p.volume;
                const bool entering = dn_local > 0.0;
                h.before = entering ? 0 : p.volume;
                h.after = entering ? p.volume : 0;
                record_hit(ordinal, h);
                return;
            }
        }
        if (pm.fast_face == FastFaceKind::IsolatedPlaneRect || pm.fast_face == FastFaceKind::IsolatedPlaneCircle) {
            const double dz = pm.identity_R ? ray.direction.z : vdot(ray.direction, pm.plane_n);
            if (!(std::abs(dz) > 1e-12)) return;
            const Vec3 rel = vsub(ray.origin, p.origin);
            const double oz = pm.identity_R ? rel.z : vdot(rel, pm.plane_n);
            const double t = -oz / dz;
            if (!(t > HIT_EPS) || !std::isfinite(t) || t > limit_bound) return;
            double vx, vy;
            if (pm.identity_R) {
                vx = rel.x + ray.direction.x * t;
                vy = rel.y + ray.direction.y * t;
            } else {
                const double ox = (rel.x * p.R(0, 0) + rel.y * p.R(1, 0)) + rel.z * p.R(2, 0);
                const double oy = (rel.x * p.R(0, 1) + rel.y * p.R(1, 1)) + rel.z * p.R(2, 1);
                const double dx = (ray.direction.x * p.R(0, 0) + ray.direction.y * p.R(1, 0)) + ray.direction.z * p.R(2, 0);
                const double dy = (ray.direction.x * p.R(0, 1) + ray.direction.y * p.R(1, 1)) + ray.direction.z * p.R(2, 1);
                vx = ox + dx * t;
                vy = oy + dy * t;
            }
            bool strictly_in = false, strictly_out = false;
            if (pm.fast_face == FastFaceKind::IsolatedPlaneRect) {
                const double ax = std::abs(vx), ay = std::abs(vy);
                if (ax > pm.outer_hx || ay > pm.outer_hy) strictly_out = true;
                else if (ax < pm.safe_hx && ay < pm.safe_hy) strictly_in = true;
            } else {
                const double r2 = vx * vx + vy * vy;
                if (r2 > pm.outer_r2) strictly_out = true;
                else if (r2 < pm.safe_r2) strictly_in = true;
            }
            if (strictly_out) return;
            if (strictly_in && std::abs(dz) > 1e-3) {
                Hit h;
                h.t = t;
                h.hit = true;
                h.geometric_normal = pm.plane_n;
                h.normal = dz > 0.0 ? Vec3{-pm.plane_n.x, -pm.plane_n.y, -pm.plane_n.z} : pm.plane_n;
                h.primitive = p.id;
                h.object = p.volume;
                const bool entering = (dz * pm.inward_sign > 0.0);
                h.before = entering ? 0 : p.volume;
                h.after = entering ? p.volume : 0;
                record_hit(ordinal, h);
                return;
            }
            resolve_general(ordinal);
            return;
        }
        resolve_general(ordinal);
    };

    if (fast.single_solid >= 0 && fast.solid_meta[fast.single_solid].is_simple_lens) {
        intersect_simple_lens(primitives, solids, fast, fast.single_solid, ray,
                              minimum, limit_bound, record_hit, resolve_general);
    } else {
        const FastSlabRay slab(ray.origin, ray.direction);
        if (fast.has_unbounded_prims) {
            for (int i : spatial.unbounded_primitives) resolve(i);
        }
        if (!spatial.nodes.empty()) {
            struct Entry { int node; double near; };
            Entry todo[128];
            size_t top = 0;
            double root;
            if (slab.interval(spatial.nodes[0].bounds, limit_bound, root)) todo[top++] = {0, root};
            while (top) {
                const Entry entry = todo[--top];
                if (entry.near > limit_bound) continue;
                const auto& n = spatial.nodes[entry.node];
                if (n.solid >= 0) {
                    const auto& sm = fast.solid_meta[n.solid];
                    if (sm.is_simple_lens) {
                        intersect_simple_lens(primitives, solids, fast, n.solid, ray,
                                              minimum, limit_bound, record_hit, resolve_general);
                    } else if (sm.is_simple_box) {
                        intersect_simple_box(primitives, solids, fast, n.solid, ray,
                                             minimum, limit_bound, record_hit, resolve_general);
                    } else if (sm.is_simple_cylinder) {
                        intersect_simple_cylinder(primitives, solids, fast, n.solid, ray,
                                                  minimum, limit_bound, record_hit, resolve_general);
                    } else {
                        for (int i : spatial.solid_primitives[n.solid]) resolve(i);
                    }
                } else {
                    double l, r;
                    const bool left = slab.interval(spatial.nodes[n.left].bounds, limit_bound, l);
                    const bool right = slab.interval(spatial.nodes[n.right].bounds, limit_bound, r);
                    if (top + 2 > 128) throw std::runtime_error("Spatial traversal capacity exceeded");
                    if (left && right) {
                        if (l < r) { todo[top++] = {n.right, r}; todo[top++] = {n.left, l}; }
                        else { todo[top++] = {n.left, l}; todo[top++] = {n.right, r}; }
                    } else if (left) todo[top++] = {n.left, l};
                    else if (right) todo[top++] = {n.right, r};
                }
            }
        }
    }

    if (touched_count == 0) return {};
    if (touched_count == 1 && !overflow_touched) {
        return spatial.scratch[touched_buf[0]];
    }
    if (!overflow_touched) {
        std::sort(touched_buf, touched_buf + touched_count);
        Hit best;
        int priority = -1;
        for (int k = 0; k < touched_count; ++k) {
            const int i = touched_buf[k];
            const Hit& h = spatial.scratch[i];
            const int volume = primitives[i].volume;
            if (volume < 0) {
                if (h.t < best.t) best = h;
            } else if (h.t < best.t - 1e-10 || (std::abs(h.t - best.t) <= 1e-10 && volume > priority)) {
                best = h;
                priority = volume;
            }
        }
        return best;
    }
    Hit best;
    int priority = -1;
    for (size_t i = 0; i < primitives.size(); i++) {
        if (spatial.stamps[i] == gen) {
            const Hit& h = spatial.scratch[i];
            const int volume = primitives[i].volume;
            if (volume < 0) {
                if (h.t < best.t) best = h;
            } else if (h.t < best.t - 1e-10 || (std::abs(h.t - best.t) <= 1e-10 && volume > priority)) {
                best = h;
                priority = volume;
            }
        }
    }
    return best;
}

// Check if a source + single-lens + single-detector scene qualifies for the vectorized
// L1-resident SoA batch wavefront path (non-qualifying rays fall back ray-by-ray to run_ray).
inline bool can_use_batch_single_lens(const Scene& scene, const FastSceneData& fast,
                                      const FastSource& fs) {
    if (fast.has_grins || fast.single_solid < 0 || fast.single_detector != 0) return false;
    const auto& sm = fast.solid_meta[fast.single_solid];
    if (!sm.is_simple_lens || !sm.identity_R) return false;
    if (!fs.collimated || !fs.identity_R || !fs.single_wl || !fs.ambient_only) return false;
    if (fs.fixed_dir.x != 0.0 || fs.fixed_dir.y != 0.0 || fs.fixed_dir.z != 1.0) return false;
    if (fs.ambient_mat.k != 0.0) return false;
    const auto& det = scene.detectors[0];
    const auto& fd = fast.det_meta[0];
    if (!fd.identity_R || (!fd.is_rect && !fd.is_circle) || det.fiber_na >= 0.0) return false;
    const auto& pf = scene.primitives[sm.prim_front];
    const auto& pb = scene.primitives[sm.prim_back];
    const auto& pmf = fast.prim_meta[sm.prim_front];
    const auto& pmb = fast.prim_meta[sm.prim_back];
    if (pmf.interaction != InteractionKind::Refractive || pmb.interaction != InteractionKind::Refractive) return false;
    if (pmf.has_coating || pmb.has_coating || pmf.has_exteriors || pmb.has_exteriors) return false;
    if (pf.sag.conic != 0.0 || pb.sag.conic != 0.0) return false;
    const auto& s = scene.solids[fast.single_solid];
    // Source must lie strictly in front of lens AABB, detector strictly behind lens AABB.
    if (!(fs.origin.z < s.bounds.low.z - 1e-4 && det.primitive.origin.z > s.bounds.high.z + 1e-4)) return false;
    if (scene.max_depth < 5) return false;
    return true;
}

template <bool BeamEnabled>
inline void trace_worker_fast(
    Scene& scene,
    const FastSceneData& fast,
    const PreparedPhysics& prepared,
    Result& result,
    std::function<RayRange()> claim,
    bool join_deferred,
    bool immediate_beam,
    const std::atomic<bool>* cancel = nullptr) {
    const auto begin = std::chrono::steady_clock::now();
    result.grin_segments.clear();
    result.optical_paths.clear();
    result.paths.clear();
    result.unresolved.clear();
    result.metrics = Metrics{};
    if constexpr (BeamEnabled) {
        std::vector<BeamCollector::CurvePiece> saved_curves;
        if (fast.has_grins) {
            saved_curves.swap(result.beam.curve_pieces);
            saved_curves.clear();
        }
        result.beam = BeamCollector(scene.beam_axis, scene.beam_planes);
        result.beam.enabled = true;
        if (immediate_beam) result.beam.defer_planes = false;
        if (fast.has_grins) result.beam.curve_pieces.swap(saved_curves);
    } else {
        result.beam.enabled = false;
        result.beam.crossing_operations = 0;
    }

    auto& total = result.metrics;
    for (auto& d : scene.detectors) d.reset();
    grin::GrinCurve curve;
    std::vector<Vec3> display_pts;
    display_pts.reserve(16);

    const bool has_grins = fast.has_grins;
    const int single_det = fast.single_detector;
    const size_t n_det = scene.detectors.size();
    const int max_depth = scene.max_depth;

    auto run_ray = [&](size_t si, const FastSource& fs, int id, const SobolCursor* sob) {
        FastState r = generate_source_fast(scene, fs, prepared, uint32_t(id), sob);
        if (r.display) {
            display_pts.clear();
            display_pts.push_back(r.position);
        }
        const PreparedWave& wave = prepared.wave(r.wavelength);
        bool alive = true, opl_seen = false, unresolved = false;
        double optical_path = 0.0;
        int bounce = 0;
        try {
            for (; bounce < max_depth && alive; bounce++) {
                const uint32_t x = uint32_t(((r.branch_state >> 18) ^ r.branch_state) >> 27);
                const uint32_t rotation = uint32_t(r.branch_state >> 59);
                const double branch_draw = double((x >> rotation) | (x << ((-rotation) & 31))) * (1.0 / 4294967296.0);
                r.branch_state = r.branch_state * UINT64_C(6364136223846793005) + r.branch_increment;
                total.steps++;
                Vec3 incoming = r.direction;
                Hit hit;
                bool curved = false;
                const grin::GrinModel* rod = nullptr;
                if (has_grins) {
                    const int owner_id = scene.spatial.owner(scene.solids, r.position + r.direction * 1e-8);
                    auto found = scene.grins.find(owner_id);
                    if (found != scene.grins.end()) rod = &found->second;
                }
                if (rod) {
                    const double start_index = grin::local_index(*rod, r.position, r.wavelength);
                    if (std::abs(start_index - r.n) > 1e-10 || r.k != 0.0)
                        throw std::runtime_error("GRIN entry medium is unresolved; move a source off the material boundary");
                    grin::propagate(*rod, r.position, r.direction, r.wavelength, curve);
                    if constexpr (BeamEnabled) {
                        result.beam.curve(fs.object, r.leg, curve, r.flux, bounce == 0);
                    }
                    physics::C3 C = physics::expand2(r.coherency2);
                    Mat3 P;
                    for (int i = 0; i < 3; i++)
                        for (int j = 0; j < 3; j++)
                            P.v[3 * i + j] = (i == j ? 1.0 : 0.0) - curve.direction[i] * curve.direction[j];
                    const auto rotated = transform_coherency(curve.Q, C);
                    auto projected = transform_coherency(P, rotated);
                    const double weight = (projected[0] + projected[4] + projected[8]).real();
                    if (!std::isfinite(weight) || !(weight > 0.0))
                        throw std::runtime_error("GRIN polarization transport lost its physical state");
                    for (auto& c : projected) c /= weight;
                    r.coherency2 = physics::project2(curve.direction, projected);
                    if (r.display) {
                        for (size_t pi = 0; pi < curve.pieces.size(); pi++) {
                            const auto& piece = curve.pieces[pi];
                            for (int k = 1; k <= 4; k++) {
                                if (pi + 1 == curve.pieces.size() && k == 4) continue;
                                display_pts.push_back(piece.position(piece.end * (double(k) / 4.0)));
                            }
                        }
                    }
                    r.position = curve.position;
                    r.direction = curve.direction;
                    r.n = curve.local_n;
                    r.k = 0.0;
                    incoming = r.direction;
                    curved = true;
                    const int before = scene.spatial.owner(scene.solids, r.position - r.direction * 1e-7);
                    const int after = scene.spatial.owner(scene.solids, r.position + r.direction * 1e-7);
                    if (before != rod->object ||
                        before != scene.spatial.owner(scene.solids, r.position - r.direction * 1.25e-8) ||
                        after != scene.spatial.owner(scene.solids, r.position + r.direction * 1.25e-8) ||
                        before == after)
                        throw std::runtime_error("GRIN boundary ownership is unresolved at existing geometry tolerances");
                    int primitive = -1;
                    for (size_t i = 0; i < scene.primitives.size(); i++) {
                        if (scene.primitives[i].volume == rod->object &&
                            scene.primitives[i].kind == GeometryKind::Grin9 &&
                            scene.primitives[i].grin_face == curve.face) {
                            primitive = int(i);
                            break;
                        }
                    }
                    if (primitive < 0) throw std::runtime_error("GRIN boundary primitive is missing");
                    hit = {0.0, vdot(incoming, curve.inward) > 0.0 ? curve.inward * -1.0 : curve.inward,
                           curve.inward, true, primitive, rod->object, before, after};
                    optical_path += curve.opl;
                    opl_seen = true;
                    result.grin_segments.push_back({fs.object, id, bounce, rod->object, curve.arc, curve.opl, curve.pz_error, curve.transport_error});
                } else {
                    hit = intersect_scene_fast(scene.spatial, scene.primitives, scene.solids, fast, {r.position, r.direction, true});
                }

                double dt = INF;
                int di = -1;
                if (!curved) {
                    if (single_det == 0) {
                        const double t_det = intersect_detector_fast(scene.detectors[0], fast.det_meta[0], r.position, r.direction, hit.t);
                        if (t_det < hit.t) { dt = t_det; di = 0; }
                    } else {
                        for (size_t i = 0; i < n_det; i++) {
                            const double t_det = intersect_detector_fast(scene.detectors[i], fast.det_meta[i], r.position, r.direction, dt);
                            if (t_det < dt) { dt = t_det; di = int(i); }
                        }
                    }
                }
                const bool detector_first = (di >= 0) && (!hit.hit || dt < hit.t);
                const double end = detector_first ? dt : hit.t;
                if constexpr (BeamEnabled) {
                    if (!curved) result.beam.segment(fs.object, r.leg, r.position, r.direction, r.flux, r.k, r.wavelength, end, bounce == 0);
                }
                if (!hit.hit && di < 0) {
                    total.add_escaped(r.flux);
                    if (r.display) display_pts.push_back(r.position);
                    alive = false;
                    break;
                }
                if (has_grins && !curved) {
                    optical_path += r.n * end;
                    opl_seen = true;
                }
                if (r.k != 0.0) {
                    double loss = 0.0, after_flux = 0.0;
                    require_physics(physics::attenuation(r.flux, r.k, r.wavelength, end, after_flux, loss), "Bulk attenuation");
                    total.add_absorbed(loss);
                    r.flux = after_flux;
                } else if (!std::isfinite(r.flux + r.wavelength + end) || r.flux < 0.0 || r.wavelength <= 0.0 || end < 0.0) {
                    require_physics(physics::Error::InvalidInput, "Bulk attenuation");
                }
                r.position.x += incoming.x * end;
                r.position.y += incoming.y * end;
                r.position.z += incoming.z * end;
                if (r.display) display_pts.push_back(r.position);

                if (detector_first) {
                    auto& det = scene.detectors[di];
                    const auto& fd = fast.det_meta[di];
                    if (det.fiber_na >= 0.0) {
                        if (r.k != 0.0) throw std::runtime_error("Fiber entrance requires a transparent ambient medium");
                        auto entrance = optical_fiber::entrance(
                            {r.direction.x, r.direction.y, r.direction.z},
                            {fd.outward.x, fd.outward.y, fd.outward.z},
                            r.n, det.fiber_core_index, det.fiber_na, r.flux, r.coherency2);
                        det.fiber_accepted += entrance.accepted;
                        det.fiber_front += entrance.front_incident;
                        if (entrance.na_eligible_incident > 0.0) det.fiber_eligible++;
                    }
                    record_detector_fast(det, fd, r.position, r.flux);
                    total.detector_hits++;
                    if (det.absorb) {
                        total.add_absorbed(r.flux);
                        alive = false;
                    }
                } else {
                    const int index = hit.primitive;
                    const auto& pm = fast.prim_meta[index];
                    if (pm.interaction == InteractionKind::Absorbing) {
                        total.add_absorbed(r.flux);
                        r.flux = 0.0;
                        alive = false;
                    } else if (pm.interaction == InteractionKind::Reflective) {
                        physics::pec2(incoming, hit.normal, r.coherency2, r.direction);
                        if constexpr (BeamEnabled) {
                            if (r.flux > 0.0) {
                                r.leg = result.beam.turn(fs.object, r.leg, index, r.position, incoming, r.direction, r.flux, pm.planar, false, true, r.flux);
                            }
                        }
                    } else {
                        const auto m1 = has_grins ? prepared.material_at(wave, hit.before, r.position) : prepared.material(wave, hit.before);
                        const auto m2 = has_grins ? prepared.material_at(wave, hit.after, r.position) : prepared.material(wave, hit.after);
                        const double dn = vdot(incoming, hit.geometric_normal);
                        const double ci = std::clamp(std::abs(dn), 0.0, 1.0);
                        const bool reverse = dn * pm.inward_sign < 0.0;
                        if (pm.has_exteriors) {
                            const auto& surface = scene.surfaces[index];
                            auto exterior = [&](int owner_id) {
                                return std::find(surface.exteriors.begin(), surface.exteriors.end(), owner_id) != surface.exteriors.end();
                            };
                            const bool entering = exterior(hit.before) && hit.after == surface.volume;
                            const bool leaving = hit.before == surface.volume && exterior(hit.after);
                            if (!(entering || leaving) || reverse != leaving)
                                throw std::runtime_error(surface.name + ": sampled coating physical boundary does not match calibration");
                        }
                        physics::Transport outgoing;
                        if (!pm.has_coating) {
                            const physics::Error err = bare_transport2_fast(
                                incoming, hit.geometric_normal, m1.n, m2.n, dn, ci,
                                r.coherency2, r.flux, branch_draw, outgoing);
                            if (err != physics::Error::Ok) require_physics(err, scene.surfaces[index].name);
                        } else {
                            const physics::Amplitudes amplitudes = prepared.evaluate(wave, index, ci, m1.n, m2.n, reverse);
                            const physics::Error err = physics::transport2(
                                incoming, hit.geometric_normal, m1.n, m2.n,
                                r.coherency2, amplitudes, r.flux, branch_draw, true, outgoing);
                            if (err != physics::Error::Ok) require_physics(err, scene.surfaces[index].name);
                        }
                        const double prior_flux = r.flux;
                        if (outgoing.surface_absorbed != 0.0) total.add_absorbed(outgoing.surface_absorbed);
                        r.flux = outgoing.flux;
                        r.direction = outgoing.direction;
                        alive = outgoing.alive;
                        if constexpr (BeamEnabled) {
                            int components = 0;
                            for (int a = 0; a < 3; a++) components += std::abs(hit.geometric_normal[a]) > 1e-8;
                            if ((outgoing.reflected || (pm.planar && components > 1)) && alive && r.flux > 0.0) {
                                r.leg = result.beam.turn(fs.object, r.leg, index, r.position, incoming, r.direction, r.flux, pm.planar, pm.guiding && hit.before == pm.volume, outgoing.reflected, prior_flux);
                            }
                        }
                        const auto next = outgoing.reflected ? m1 : m2;
                        r.n = next.n;
                        r.k = next.k;
                    }
                }
                if (alive && bounce + 1 >= max_depth) {
                    total.add_truncated(r.flux);
                    alive = false;
                    if (r.display) display_pts.push_back(r.position);
                }
            }
        } catch (const std::exception& error) {
            unresolved = true;
            alive = false;
            total.add_unresolved(r.flux);
            total.unresolved_rays++;
            if (result.unresolved.size() < UNRESOLVED_EVENT_LIMIT) {
                result.unresolved.push_back({fs.object, id, bounce, r.position, error.what()});
            }
            if (r.display) display_pts.push_back(r.position);
        }
        if (opl_seen && !unresolved) result.optical_paths.push_back({fs.object, id, optical_path});
        if (r.display && display_pts.size() > 1) {
            result.paths.push_back({fs.object, id, r.wavelength, display_pts});
        }
    };

    // Vectorized batch wavefront path for coaxial single-lens scenes when !BeamEnabled.
    auto run_chunk_batch_lens = [&](size_t si, const FastSource& fs, int start_id, int count) {
        constexpr int B = 256;
        const auto& s = scene.solids[fast.single_solid];
        const auto& sm = fast.solid_meta[fast.single_solid];
        const auto& pf = scene.primitives[sm.prim_front];
        const auto& pb = scene.primitives[sm.prim_back];
        const auto& pmf = fast.prim_meta[sm.prim_front];
        const auto& pmb = fast.prim_meta[sm.prim_back];
        auto& det = scene.detectors[0];
        const auto& fd = fast.det_meta[0];
        const auto& wave = prepared.wave(fs.wl0);
        const auto m_air = prepared.material(wave, 0);
        const auto m_lens = prepared.material(wave, s.id);
        const double n_air = m_air.n, n_lens = m_lens.n;
        if (std::abs(n_air - n_lens) < 1e-14 || !(n_air > 0.0) || !(n_lens > 0.0)) {
            for (int k = 0; k < count; ++k) run_ray(si, fs, start_id + k, nullptr);
            return;
        }
        const double eta_in = n_air / n_lens, eta_out = n_lens / n_air;
        const double alpha_lens = m_lens.k == 0.0 ? 0.0 : (4.0 * physics::PI * m_lens.k / fs.wl0) * 1e3;
        const double cf = pf.sag.c, cb = pb.sag.c;
        const double lx = pf.origin.x, ly = pf.origin.y;
        const double zf0 = pf.origin.z, zb0 = pb.origin.z, zd0 = det.primitive.origin.z;
        const double safe_rf2 = pmf.safe_r2, safe_rb2 = pmb.safe_r2;
        const double apf2 = pf.sag.aperture * pf.sag.aperture;
        const double apb2 = pb.sag.aperture * pb.sag.aperture;
        const double r_frust = std::min(scene.primitives[sm.prim_frustum].r_front, scene.primitives[sm.prim_frustum].r_back);
        const double r_frust2 = r_frust * r_frust;
        constexpr double INV_2_30 = 1.0 / 1073741824.0;
        constexpr double INV_2_32 = 1.0 / 4294967296.0;

        double d0a[B], anga[B], rada[B], sa[B], ca[B];
        double ox[B], oy[B], oz[B], dx[B], dy[B], dz[B], flx[B], draw0[B], draw1[B];
        double atten_arg[B], atten_exp[B];
        int exp_idx[B];
        uint8_t fast_ok[B];

        SobolCursor sob_cursor(scene.sobol, uint32_t(start_id), 2);
        for (int base = start_id; base < start_id + count; base += B) {
            const int n = std::min(B, start_id + count - base);
            if (fs.xy_ellipse) {
                if (fs.is_sobol) {
                    for (int k = 0; k < n; ++k) {
                        d0a[k] = double(sob_cursor.q[0]) * INV_2_30;
                        anga[k] = (2.0 * physics::PI) * (double(sob_cursor.q[1]) * INV_2_30);
                        sob_cursor.advance();
                    }
                } else {
                    for (int k = 0; k < n; ++k) {
                        const uint32_t id = uint32_t(base + k);
                        d0a[k] = double(pcg32_fast0(fs.seed_mix, id, 0)) * INV_2_32;
                        anga[k] = (2.0 * physics::PI) * (double(pcg32_fast0(fs.seed_mix, id, UINT64_C(1) * UINT64_C(0xc2b2ae3d27d4eb4f))) * INV_2_32);
                    }
                }
#ifdef __APPLE__
                int nn = n;
                vvsqrt(rada, d0a, &nn);
                vvsincos(sa, ca, anga, &nn);
#else
                for (int k = 0; k < n; ++k) {
                    rada[k] = std::sqrt(d0a[k]);
                    sa[k] = std::sin(anga[k]);
                    ca[k] = std::cos(anga[k]);
                }
#endif
                for (int k = 0; k < n; ++k) {
                    ox[k] = rada[k] * ca[k] * fs.sx + fs.origin.x;
                    oy[k] = rada[k] * sa[k] * fs.sy + fs.origin.y;
                    oz[k] = fs.origin.z;
                }
            } else {
                if (fs.is_sobol) {
                    for (int k = 0; k < n; ++k) {
                        const double u0 = double(sob_cursor.q[0]) * INV_2_30;
                        const double u1 = double(sob_cursor.q[1]) * INV_2_30;
                        sob_cursor.advance();
                        ox[k] = (2.0 * u0 - 1.0) * fs.sx + fs.origin.x;
                        oy[k] = (2.0 * u1 - 1.0) * fs.sy + fs.origin.y;
                        oz[k] = fs.origin.z;
                    }
                } else {
                    for (int k = 0; k < n; ++k) {
                        const uint32_t id = uint32_t(base + k);
                        const double u0 = double(pcg32_fast0(fs.seed_mix, id, 0)) * INV_2_32;
                        const double u1 = double(pcg32_fast0(fs.seed_mix, id, UINT64_C(1) * UINT64_C(0xc2b2ae3d27d4eb4f))) * INV_2_32;
                        ox[k] = (2.0 * u0 - 1.0) * fs.sx + fs.origin.x;
                        oy[k] = (2.0 * u1 - 1.0) * fs.sy + fs.origin.y;
                        oz[k] = fs.origin.z;
                    }
                }
            }

            for (int k = 0; k < n; ++k) {
                const uint32_t id = uint32_t(base + k);
                const int batch = std::min(16384, fs.count - int(id / 16384) * 16384);
                double f = fs.power / batch;
                if (batch != fs.count) f *= double(batch) / fs.count;
                flx[k] = f;
                const uint64_t inc = (physics::splitmix64(uint64_t(id) * UINT64_C(0x9e3779b97f4a7c15) ^ (UINT64_C(5) * UINT64_C(0xc2b2ae3d27d4eb4f))) << 1) | 1;
                uint64_t bs = (inc + fs.seed_mix) * UINT64_C(6364136223846793005) + inc;
                const uint32_t x0 = uint32_t(((bs >> 18) ^ bs) >> 27), r0 = uint32_t(bs >> 59);
                draw0[k] = double((x0 >> r0) | (x0 << ((-r0) & 31))) * INV_2_32;
                bs = bs * UINT64_C(6364136223846793005) + inc;
                const uint32_t x1 = uint32_t(((bs >> 18) ^ bs) >> 27), r1 = uint32_t(bs >> 59);
                draw1[k] = double((x1 >> r1) | (x1 << ((-r1) & 31))) * INV_2_32;
                const bool disp = fs.display_all ||
                    pcg32_fast0(fs.seed_mix, id, UINT64_C(11) * UINT64_C(0xc2b2ae3d27d4eb4f)) < fs.display_thresh;
                fast_ok[k] = disp ? 0 : 1;
            }

            // Bounce 0: collimated (0,0,1) -> front spherical face
            for (int k = 0; k < n; ++k) {
                if (!fast_ok[k]) continue;
                const double x = ox[k] - lx, y = oy[k] - ly;
                const double r2 = x * x + y * y;
                if (r2 >= safe_rf2 || r2 > apf2 || r2 >= r_frust2) { fast_ok[k] = 0; continue; }
                const double rad_in = 1.0 - (cf * cf) * r2;
                if (rad_in <= 1e-6) { fast_ok[k] = 0; continue; }
                const double root = std::sqrt(rad_in);
                const double sag = (cf == 0.0) ? 0.0 : (cf * r2) / (1.0 + root);
                const double t0 = (zf0 + sag) - oz[k];
                if (!(t0 > HIT_EPS)) { fast_ok[k] = 0; continue; }
                const double ci = root;
                const double sin2 = (eta_in * eta_in) * std::max(0.0, 1.0 - ci * ci);
                if (sin2 > 1.0) { fast_ok[k] = 0; continue; }
                const double ct = std::sqrt(1.0 - sin2);
                const double rs = (n_air * ci - n_lens * ct) / (n_air * ci + n_lens * ct);
                const double rp = (n_lens * ci - n_air * ct) / (n_lens * ci + n_air * ct);
                const double Rs = rs * rs, Rp = rp * rp;
                const double pR = std::clamp(0.5 * (Rs + Rp), 0.0, 1.0);
                if (draw0[k] < pR) { fast_ok[k] = 0; continue; }
                const double Ts = std::max(0.0, 1.0 - Rs), Tp = std::max(0.0, 1.0 - Rp);
                const double pT = std::clamp(0.5 * (Ts + Tp), 0.0, 1.0);
                if (!(pT > 1e-300)) { fast_ok[k] = 0; continue; }
                const double f_nf = eta_in * ci - ct;
                const double dtx = f_nf * (cf * x);
                const double dty = f_nf * (cf * y);
                const double dtz = eta_in - f_nf * root;
                const double inv_dt = 1.0 / std::sqrt(dtx * dtx + dty * dty + dtz * dtz);
                dx[k] = dtx * inv_dt; dy[k] = dty * inv_dt; dz[k] = dtz * inv_dt;
                oz[k] = zf0 + sag;
                d0a[k] = (0.5 * Ts) / pT;
                anga[k] = (0.5 * Tp) / pT;
            }

            // Bounce 1: inside lens -> back spherical face
            int exp_n = 0;
            for (int k = 0; k < n; ++k) {
                if (!fast_ok[k]) continue;
                const double x0 = ox[k] - lx, y0 = oy[k] - ly, z0 = oz[k] - zb0;
                const double dkx = dx[k], dky = dy[k], dkz = dz[k];
                double t1;
                if (cb == 0.0) {
                    if (!(std::abs(dkz) > 1e-12)) { fast_ok[k] = 0; continue; }
                    t1 = -z0 / dkz;
                } else {
                    const double a = cb * ((dkx * dkx + dky * dky) + dkz * dkz);
                    const double b = 2.0 * (cb * ((x0 * dkx + y0 * dky) + z0 * dkz) - dkz);
                    const double c0 = cb * ((x0 * x0 + y0 * y0) + z0 * z0) - 2.0 * z0;
                    const double disc = b * b - 4.0 * a * c0;
                    if (disc < 0.0) { fast_ok[k] = 0; continue; }
                    const double sd = std::sqrt(std::max(disc, 1e-12));
                    const double qv = -0.5 * (b + (b >= 0.0 ? 1.0 : -1.0) * sd);
                    const bool aok = std::abs(a) > 1e-30, qok = std::abs(qv) > 1e-30;
                    t1 = INF;
                    if (aok) {
                        const double r1 = qv / a;
                        if (r1 > HIT_EPS && 1.0 - cb * (z0 + dkz * r1) >= 0.0) t1 = r1;
                    }
                    if (qok) {
                        const double r2_root = c0 / qv;
                        if (r2_root > HIT_EPS && r2_root < t1 && 1.0 - cb * (z0 + dkz * r2_root) >= 0.0) t1 = r2_root;
                    }
                }
                if (!std::isfinite(t1) || !(t1 > HIT_EPS)) { fast_ok[k] = 0; continue; }
                const double vx = x0 + dkx * t1, vy = y0 + dky * t1, vz = z0 + dkz * t1;
                const double r2 = vx * vx + vy * vy;
                if (r2 >= safe_rb2 || r2 > apb2 || r2 >= r_frust2) { fast_ok[k] = 0; continue; }
                const double rad_in = 1.0 - (cb * cb) * r2;
                if (rad_in <= 1e-6) { fast_ok[k] = 0; continue; }
                const double root = std::sqrt(rad_in);
                const double ngx = -cb * vx, ngy = -cb * vy, ngz = root;
                const double dn = (dkx * ngx + dky * ngy) + dkz * ngz;
                if (dn <= 1e-3) { fast_ok[k] = 0; continue; }
                const double ci = std::min(dn, 1.0);
                const double sin2 = (eta_out * eta_out) * std::max(0.0, 1.0 - ci * ci);
                if (sin2 > 1.0) { fast_ok[k] = 0; continue; }
                const double ct = std::sqrt(1.0 - sin2);
                const double rs = (n_lens * ci - n_air * ct) / (n_lens * ci + n_air * ct);
                const double rp = (n_air * ci - n_lens * ct) / (n_air * ci + n_lens * ct);
                const double Rs = rs * rs, Rp = rp * rp;
                // Meridional plane is invariant for coaxial spherical surfaces (s_0 // s_1),
                // except at r2==0 (normal incidence) where Rs==Rp so pR is basis-invariant!
                const double pR = std::clamp(d0a[k] * Rs + anga[k] * Rp, 0.0, 1.0);
                if (draw1[k] < pR) { fast_ok[k] = 0; continue; }
                const double Ts = std::max(0.0, 1.0 - Rs), Tp = std::max(0.0, 1.0 - Rp);
                const double pT = std::clamp(d0a[k] * Ts + anga[k] * Tp, 0.0, 1.0);
                if (!(pT > 1e-300)) { fast_ok[k] = 0; continue; }
                if (alpha_lens != 0.0) {
                    atten_arg[exp_n] = -alpha_lens * t1;
                    exp_idx[exp_n] = k;
                    exp_n++;
                }
                const double f_nf = eta_out * ci - ct;
                const double dtx = eta_out * dkx - f_nf * ngx;
                const double dty = eta_out * dky - f_nf * ngy;
                const double dtz = eta_out * dkz - f_nf * ngz;
                const double inv_dt = 1.0 / std::sqrt(dtx * dtx + dty * dty + dtz * dtz);
                ox[k] = lx + vx; oy[k] = ly + vy; oz[k] = zb0 + vz;
                dx[k] = dtx * inv_dt; dy[k] = dty * inv_dt; dz[k] = dtz * inv_dt;
            }

            if (exp_n > 0) {
#ifdef __APPLE__
                vvexp(atten_exp, atten_arg, &exp_n);
#else
                for (int i = 0; i < exp_n; ++i) atten_exp[i] = std::exp(atten_arg[i]);
#endif
                // Store post-attenuation flux and loss per ray; commit absorbed only after Bounce 2 confirms fast_ok.
                for (int i = 0; i < exp_n; ++i) {
                    const int k = exp_idx[i];
                    const double after = flx[k] * atten_exp[i];
                    atten_arg[k] = flx[k] - after; // reuse atten_arg[k] as bulk loss for ray k
                    flx[k] = after;
                }
            }

            // Bounce 2: back face -> detector + Bounce 3 escape
            for (int k = 0; k < n; ++k) {
                if (!fast_ok[k]) continue;
                const double dkz = dz[k];
                if (dkz <= 1e-12) { fast_ok[k] = 0; continue; }
                const double td = (zd0 - oz[k]) / dkz;
                if (!(td > HIT_EPS)) { fast_ok[k] = 0; continue; }
                if (alpha_lens != 0.0) total.add_absorbed(atten_arg[k]);
                const double hx = ox[k] + dx[k] * td;
                const double hy = oy[k] + dy[k] * td;
                const double px_rel = hx - det.primitive.origin.x;
                const double py_rel = hy - det.primitive.origin.y;
                const bool hit_det = fd.is_rect
                    ? (std::abs(px_rel) <= fd.half_w && std::abs(py_rel) <= fd.half_h)
                    : (px_rel * px_rel + py_rel * py_rel <= fd.ap2);
                if (hit_det) {
                    record_detector_fast(det, fd, {hx, hy, zd0}, flx[k]);
                    total.detector_hits++;
                    if (det.absorb) {
                        total.add_absorbed(flx[k]);
                        total.steps += 3;
                    } else {
                        total.add_escaped(flx[k]);
                        total.steps += 4;
                    }
                } else {
                    total.add_escaped(flx[k]);
                    total.steps += 3;
                }
            }

            // Exact scalar fallback for reflected, display, rim, grazing or non-hitting rays.
            for (int k = 0; k < n; ++k) {
                if (!fast_ok[k]) {
                    run_ray(si, fs, base + k, nullptr);
                }
            }
        }
    };

    auto run_chunk = [&](size_t si, const FastSource& fs, int start_id, int count) {
        if constexpr (!BeamEnabled) {
            if (count >= 32 && can_use_batch_single_lens(scene, fast, fs)) {
                run_chunk_batch_lens(si, fs, start_id, count);
                return;
            }
        }
        if (fs.is_sobol && count > 0) {
            const int ndims = fs.single_wl ? (fs.collimated ? 2 : 4) : 5;
            SobolCursor sob(scene.sobol, uint32_t(start_id), ndims);
            for (int k = 0; k < count; ++k) {
                run_ray(si, fs, start_id + k, &sob);
                if (k + 1 < count) sob.advance();
            }
        } else {
            for (int k = 0; k < count; ++k) run_ray(si, fs, start_id + k, nullptr);
        }
    };

    if (!claim) {
        for (size_t si = 0; si < fast.src_meta.size(); ++si) {
            if (cancel && cancel->load(std::memory_order_relaxed)) throw std::runtime_error("Trace cancelled");
            const auto& fs = fast.src_meta[si];
            total.launched += fs.count;
            total.add_input(fs.power);
            run_chunk(si, fs, 0, fs.count);
        }
    } else {
        while (true) {
            if (cancel && cancel->load(std::memory_order_relaxed)) throw std::runtime_error("Trace cancelled");
            const RayRange range = claim();
            if (range.end <= range.begin) break;
            int global = range.begin;
            while (global < range.end) {
                int id = global;
                size_t si = 0;
                for (; si < fast.src_meta.size(); ++si) {
                    if (id < fast.src_meta[si].count) break;
                    id -= fast.src_meta[si].count;
                }
                if (si >= fast.src_meta.size()) throw std::runtime_error("Invalid claimed ray range");
                const auto& fs = fast.src_meta[si];
                const int chunk_end = std::min(range.end - global, fs.count - id);
                total.launched += chunk_end;
                total.add_input(fs.power * (double(chunk_end) / double(fs.count)));
                run_chunk(si, fs, id, chunk_end);
                global += chunk_end;
            }
        }
    }
    if constexpr (BeamEnabled) {
        if (!join_deferred) result.beam.complete_local();
    }
    for (auto& d : scene.detectors) {
        d.finish();
        total.add_recorded(d.power);
    }
    const double residual = total.residual();
    if (!std::isfinite(residual) || (total.input > 0.0 && std::abs(residual) / total.input > 1e-8)) {
        throw std::runtime_error("Compiled trace failed power conservation");
    }
    result.trace_ms = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - begin).count();
}

} // namespace optical_fast
