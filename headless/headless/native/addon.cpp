// Zero-dependency Node.js N-API native addon for Optical Workbench headless.
// Exposes high-performance native C++ NSC (and sequential) simulation engines
// directly in-process with non-blocking async trace execution.
#include <node_api.h>
#include "nsc_engine.hpp"
#include "seq_engine.hpp"
#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <unordered_map>

namespace {

std::mutex g_mutex;
uint64_t g_next_id = 1;
std::unordered_map<uint64_t, std::shared_ptr<optical_fast::FastNscEngine>> g_engines;

std::shared_ptr<optical_fast::FastNscEngine> find_engine(uint64_t id) {
    std::lock_guard<std::mutex> lock(g_mutex);
    auto it = g_engines.find(id);
    if (it == g_engines.end()) return nullptr;
    return it->second;
}

std::string get_utf8_string(napi_env env, napi_value val) {
    size_t len = 0;
    napi_get_value_string_utf8(env, val, nullptr, 0, &len);
    std::string out(len, '\0');
    napi_get_value_string_utf8(env, val, out.data(), len + 1, &len);
    return out;
}

void set_prop(napi_env env, napi_value obj, const char* key, napi_value val) {
    napi_set_named_property(env, obj, key, val);
}

napi_value make_double(napi_env env, double v) {
    napi_value out;
    napi_create_double(env, v, &out);
    return out;
}

napi_value make_int32(napi_env env, int32_t v) {
    napi_value out;
    napi_create_int32(env, v, &out);
    return out;
}

napi_value make_string(napi_env env, const std::string& s) {
    napi_value out;
    napi_create_string_utf8(env, s.data(), s.size(), &out);
    return out;
}

napi_value make_null(napi_env env) {
    napi_value out;
    napi_get_null(env, &out);
    return out;
}

napi_value throw_err(napi_env env, const char* msg) {
    napi_throw_error(env, nullptr, msg);
    return nullptr;
}

napi_value build_summary_js(napi_env env, const optical_fast::SummaryOutput& out) {
    napi_value root;
    napi_create_object(env, &root);

    // metrics
    napi_value metrics;
    napi_create_object(env, &metrics);
    const auto& m = out.metrics;
    set_prop(env, metrics, "launched", make_double(env, double(m.launched)));
    set_prop(env, metrics, "inputPower", make_double(env, m.input));
    set_prop(env, metrics, "recordedPower", make_double(env, m.recorded));
    set_prop(env, metrics, "absorbedPower", make_double(env, m.absorbed));
    set_prop(env, metrics, "escapedPower", make_double(env, m.escaped));
    set_prop(env, metrics, "truncatedPower", make_double(env, m.truncated));
    set_prop(env, metrics, "unresolvedPower", make_double(env, m.unresolved));
    set_prop(env, metrics, "unresolvedRays", make_double(env, double(m.unresolved_rays)));
    set_prop(env, metrics, "energyResidual", make_double(env, m.residual()));
    set_prop(env, root, "metrics", metrics);

    // detectors
    napi_value dets;
    napi_create_array_with_length(env, out.detectors.size(), &dets);
    for (size_t i = 0; i < out.detectors.size(); ++i) {
        const auto& d = out.detectors[i];
        napi_value row;
        napi_create_object(env, &row);
        set_prop(env, row, "object", make_int32(env, d.object));
        set_prop(env, row, "name", d.name.empty() ? make_null(env) : make_string(env, d.name));
        set_prop(env, row, "hits", make_double(env, double(d.hits)));
        set_prop(env, row, "power", make_double(env, d.power));
        if (d.has_rms) {
            set_prop(env, row, "rmsRadius", make_double(env, d.rms_radius));
        } else {
            set_prop(env, row, "rmsRadius", make_null(env));
        }
        if (d.has_centroid) {
            napi_value cent;
            napi_create_array_with_length(env, 2, &cent);
            napi_set_element(env, cent, 0, make_double(env, d.cx));
            napi_set_element(env, cent, 1, make_double(env, d.cy));
            set_prop(env, row, "centroid", cent);
        } else {
            napi_value cent;
            napi_create_array_with_length(env, 2, &cent);
            napi_set_element(env, cent, 0, make_null(env));
            napi_set_element(env, cent, 1, make_null(env));
            set_prop(env, row, "centroid", cent);
        }
        if (d.has_fiber) {
            napi_value fib;
            napi_create_object(env, &fib);
            set_prop(env, fib, "acceptedPower", make_double(env, d.fiber_accepted));
            set_prop(env, fib, "frontPower", make_double(env, d.fiber_front));
            set_prop(env, fib, "eligibleHits", make_double(env, double(d.fiber_eligible)));
            set_prop(env, fib, "notAcceptedPower", make_double(env, d.fiber_not_accepted));
            set_prop(env, row, "fiber", fib);
        } else {
            set_prop(env, row, "fiber", make_null(env));
        }
        set_prop(env, row, "nx", make_int32(env, d.nx));
        set_prop(env, row, "ny", make_int32(env, d.ny));
        set_prop(env, row, "width", make_double(env, d.width));
        set_prop(env, row, "height", make_double(env, d.height));
        set_prop(env, row, "peakIrradiance", make_double(env, d.peak_irradiance));
        napi_set_element(env, dets, uint32_t(i), row);
    }
    set_prop(env, root, "detectors", dets);

    // unresolved
    napi_value unres;
    napi_create_array_with_length(env, out.unresolved.size(), &unres);
    for (size_t i = 0; i < out.unresolved.size(); ++i) {
        const auto& u = out.unresolved[i];
        napi_value item, pos;
        napi_create_object(env, &item);
        napi_create_array_with_length(env, 3, &pos);
        napi_set_element(env, pos, 0, make_double(env, u.position.x));
        napi_set_element(env, pos, 1, make_double(env, u.position.y));
        napi_set_element(env, pos, 2, make_double(env, u.position.z));
        set_prop(env, item, "source", make_int32(env, u.source));
        set_prop(env, item, "rayId", make_int32(env, u.ray));
        set_prop(env, item, "bounce", make_int32(env, u.bounce));
        set_prop(env, item, "position", pos);
        set_prop(env, item, "reason", make_string(env, u.reason));
        napi_set_element(env, unres, uint32_t(i), item);
    }
    set_prop(env, root, "unresolved", unres);
    set_prop(env, root, "elapsedMs", make_double(env, out.elapsed_ms));
    set_prop(env, root, "physicalMs", make_double(env, out.physical_ms));
    set_prop(env, root, "steps", make_double(env, double(out.steps)));
    return root;
}

napi_value build_full_js(napi_env env, const optical_fast::FullOutput& out) {
    napi_value root;
    napi_create_object(env, &root);
    set_prop(env, root, "metadataJson", make_string(env, out.metadata));
    set_prop(env, root, "physicalMs", make_double(env, out.physical_ms));
    napi_value bufs;
    napi_create_array_with_length(env, out.buffers.size(), &bufs);
    for (size_t i = 0; i < out.buffers.size(); ++i) {
        const auto& b = out.buffers[i];
        const size_t bytes = b.values.size() * sizeof(double);
        void* data = nullptr;
        napi_value ab, ta;
        napi_create_arraybuffer(env, bytes, &data, &ab);
        if (bytes > 0 && data) std::memcpy(data, b.values.data(), bytes);
        napi_create_typedarray(env, napi_float64_array, b.values.size(), ab, 0, &ta);
        napi_set_element(env, bufs, uint32_t(i), ta);
    }
    set_prop(env, root, "buffers", bufs);
    return root;
}

template <typename T>
napi_value make_typed_array(napi_env env, napi_typedarray_type type, const std::vector<T>& vec) {
    const size_t bytes = vec.size() * sizeof(T);
    void* data = nullptr;
    napi_value ab, ta;
    napi_create_arraybuffer(env, bytes, &data, &ab);
    if (bytes > 0 && data) std::memcpy(data, vec.data(), bytes);
    napi_create_typedarray(env, type, vec.size(), ab, 0, &ta);
    return ta;
}

napi_value build_live_js(napi_env env, const optical_fast::LiveOutput& out) {
    napi_value root;
    napi_create_object(env, &root);

    // metrics
    napi_value metrics;
    napi_create_object(env, &metrics);
    const auto& m = out.metrics;
    set_prop(env, metrics, "launched", make_double(env, double(m.launched)));
    set_prop(env, metrics, "inputPower", make_double(env, m.input));
    set_prop(env, metrics, "detectorPower", make_double(env, m.recorded));
    set_prop(env, metrics, "recordedPower", make_double(env, m.recorded));
    set_prop(env, metrics, "absorbedPower", make_double(env, m.absorbed));
    set_prop(env, metrics, "escapedPower", make_double(env, m.escaped));
    set_prop(env, metrics, "truncatedPower", make_double(env, m.truncated));
    set_prop(env, metrics, "unresolvedPower", make_double(env, m.unresolved));
    set_prop(env, metrics, "unresolvedRays", make_double(env, double(m.unresolved_rays)));
    set_prop(env, metrics, "energyResidual", make_double(env, m.residual()));
    set_prop(env, root, "metrics", metrics);

    // rays
    napi_value rays;
    napi_create_object(env, &rays);
    set_prop(env, rays, "count", make_int32(env, int32_t(out.ray_count)));
    set_prop(env, rays, "coords", make_typed_array(env, napi_float32_array, out.ray_coords));
    set_prop(env, rays, "offsets", make_typed_array(env, napi_uint32_array, out.ray_offsets));
    set_prop(env, rays, "wavelengths", make_typed_array(env, napi_float32_array, out.ray_wavelengths));
    set_prop(env, root, "rays", rays);

    // detectors
    napi_value dets;
    napi_create_array_with_length(env, out.detectors.size(), &dets);
    for (size_t i = 0; i < out.detectors.size(); ++i) {
        const auto& d = out.detectors[i];
        napi_value row;
        napi_create_object(env, &row);
        set_prop(env, row, "object", make_int32(env, d.object));
        set_prop(env, row, "name", d.name.empty() ? make_null(env) : make_string(env, d.name));
        set_prop(env, row, "hits", make_double(env, double(d.hits)));
        set_prop(env, row, "power", make_double(env, d.power));
        if (d.has_rms) {
            set_prop(env, row, "rmsRadius", make_double(env, d.rms_radius));
        } else {
            set_prop(env, row, "rmsRadius", make_null(env));
        }
        napi_value cent;
        napi_create_array_with_length(env, 2, &cent);
        if (d.has_centroid) {
            napi_set_element(env, cent, 0, make_double(env, d.cx));
            napi_set_element(env, cent, 1, make_double(env, d.cy));
        } else {
            napi_set_element(env, cent, 0, make_null(env));
            napi_set_element(env, cent, 1, make_null(env));
        }
        set_prop(env, row, "centroid", cent);
        if (d.has_fiber) {
            napi_value fib;
            napi_create_object(env, &fib);
            set_prop(env, fib, "acceptedPower", make_double(env, d.fiber_accepted));
            set_prop(env, fib, "frontPower", make_double(env, d.fiber_front));
            set_prop(env, fib, "eligibleHits", make_double(env, double(d.fiber_eligible)));
            set_prop(env, fib, "notAcceptedPower", make_double(env, d.fiber_not_accepted));
            set_prop(env, row, "fiber", fib);
        } else {
            set_prop(env, row, "fiber", make_null(env));
        }
        set_prop(env, row, "nx", make_int32(env, d.nx));
        set_prop(env, row, "ny", make_int32(env, d.ny));
        set_prop(env, row, "nativeNx", make_int32(env, d.native_nx));
        set_prop(env, row, "nativeNy", make_int32(env, d.native_ny));
        set_prop(env, row, "width", make_double(env, d.width));
        set_prop(env, row, "height", make_double(env, d.height));
        set_prop(env, row, "peakIrradiance", make_double(env, d.peak_irradiance));
        if (d.has_grid) {
            set_prop(env, row, "grid", make_typed_array(env, napi_float32_array, d.grid));
        } else {
            set_prop(env, row, "grid", make_null(env));
        }
        napi_set_element(env, dets, uint32_t(i), row);
    }
    set_prop(env, root, "detectors", dets);

    // unresolved
    napi_value unres;
    napi_create_array_with_length(env, out.unresolved.size(), &unres);
    for (size_t i = 0; i < out.unresolved.size(); ++i) {
        const auto& u = out.unresolved[i];
        napi_value item, pos;
        napi_create_object(env, &item);
        napi_create_array_with_length(env, 3, &pos);
        napi_set_element(env, pos, 0, make_double(env, u.position.x));
        napi_set_element(env, pos, 1, make_double(env, u.position.y));
        napi_set_element(env, pos, 2, make_double(env, u.position.z));
        set_prop(env, item, "source", make_int32(env, u.source));
        set_prop(env, item, "rayId", make_int32(env, u.ray));
        set_prop(env, item, "bounce", make_int32(env, u.bounce));
        set_prop(env, item, "position", pos);
        set_prop(env, item, "reason", make_string(env, u.reason));
        napi_set_element(env, unres, uint32_t(i), item);
    }
    set_prop(env, root, "unresolved", unres);
    set_prop(env, root, "elapsedMs", make_double(env, out.elapsed_ms));
    set_prop(env, root, "physicalMs", make_double(env, out.physical_ms));
    set_prop(env, root, "steps", make_double(env, double(out.steps)));
    return root;
}

napi_value nscCreate(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < 2) return throw_err(env, "nscCreate(sceneJson, threads) requires 2 arguments");
    std::string json = get_utf8_string(env, args[0]);
    int32_t threads = 1;
    napi_get_value_int32(env, args[1], &threads);
    if (threads < 1 || threads > 10) return throw_err(env, "threads must be between 1 and 10");
    try {
        auto eng = std::make_shared<optical_fast::FastNscEngine>(json.data(), json.size(), size_t(threads));
        uint64_t id = 0;
        {
            std::lock_guard<std::mutex> lock(g_mutex);
            id = g_next_id++;
            g_engines.emplace(id, std::move(eng));
        }
        return make_double(env, double(id));
    } catch (const std::exception& e) {
        return throw_err(env, e.what());
    }
}

napi_value nscDestroy(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < 1) return nullptr;
    double id_d = 0;
    napi_get_value_double(env, args[0], &id_d);
    uint64_t id = uint64_t(id_d);
    std::shared_ptr<optical_fast::FastNscEngine> removed;
    {
        std::lock_guard<std::mutex> lock(g_mutex);
        auto it = g_engines.find(id);
        if (it != g_engines.end()) {
            removed = std::move(it->second);
            g_engines.erase(it);
        }
    }
    if (removed) removed->cancel();
    napi_value undef;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value nscCancel(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc >= 1) {
        double id_d = 0;
        napi_get_value_double(env, args[0], &id_d);
        if (auto eng = find_engine(uint64_t(id_d))) eng->cancel();
    }
    napi_value undef;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value nscReload(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < 2) return throw_err(env, "nscReload(handle, sceneJson) requires 2 arguments");
    double handle_d = 0;
    napi_get_value_double(env, args[0], &handle_d);
    auto engine = find_engine(uint64_t(handle_d));
    if (!engine) return throw_err(env, "Invalid NSC engine handle");
    std::string scene_json = get_utf8_string(env, args[1]);
    try {
        engine->reload(scene_json.data(), scene_json.size());
    } catch (const std::exception& e) {
        return throw_err(env, e.what());
    }
    napi_value undef;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value nscUpdatePlacements(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < 2) return throw_err(env, "nscUpdatePlacements(handle, patchJson) requires 2 arguments");
    double id_d = 0;
    napi_get_value_double(env, args[0], &id_d);
    auto eng = find_engine(uint64_t(id_d));
    if (!eng) return throw_err(env, "Invalid optical scene handle");
    std::string json = get_utf8_string(env, args[1]);
    try {
        eng->update_placements(json.data(), json.size());
    } catch (const std::exception& e) {
        return throw_err(env, e.what());
    }
    napi_value undef;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value nscUpdateSources(napi_env env, napi_callback_info info) {
    size_t argc = 2;
    napi_value args[2];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < 2) return throw_err(env, "nscUpdateSources(handle, sourcesJson) requires 2 arguments");
    double id_d = 0;
    napi_get_value_double(env, args[0], &id_d);
    auto eng = find_engine(uint64_t(id_d));
    if (!eng) return throw_err(env, "Invalid optical scene handle");
    std::string json = get_utf8_string(env, args[1]);
    try {
        eng->update_sources(json.data(), json.size());
    } catch (const std::exception& e) {
        return throw_err(env, e.what());
    }
    napi_value undef;
    napi_get_undefined(env, &undef);
    return undef;
}

napi_value make_double_array(napi_env env, const std::vector<double>& v) {
    napi_value arr;
    napi_create_array_with_length(env, v.size(), &arr);
    for (size_t i = 0; i < v.size(); i++) {
        napi_set_element(env, arr, uint32_t(i), make_double(env, v[i]));
    }
    return arr;
}

napi_value make_int_array(napi_env env, const std::vector<int>& v) {
    napi_value arr;
    napi_create_array_with_length(env, v.size(), &arr);
    for (size_t i = 0; i < v.size(); i++) {
        napi_set_element(env, arr, uint32_t(i), make_int32(env, v[i]));
    }
    return arr;
}

napi_value build_fiber_budget_js(napi_env env, const optical_fast::raman::FiberBudget& f) {
    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "frontHits", make_double(env, double(f.hits)));
    set_prop(env, obj, "frontIncident", make_double(env, f.front));
    set_prop(env, obj, "accepted", make_double(env, f.accepted));
    set_prop(env, obj, "facetReflection", make_double(env, f.reflected));
    set_prop(env, obj, "outsideNaTransmission", make_double(env, f.outside));
    return obj;
}

napi_value build_incidence_js(napi_env env, const optical_fast::raman::IncidenceSummary& inc) {
    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "bypass", make_double(env, inc.bypass));
    set_prop(env, obj, "viaOptic", make_double(env, inc.viaOptic));
    set_prop(env, obj, "p95Deg", inc.hasP95 ? make_double(env, inc.p95Deg) : make_null(env));
    set_prop(env, obj, "p99Deg", inc.hasP99 ? make_double(env, inc.p99Deg) : make_null(env));
    set_prop(env, obj, "meanDeg", inc.hasMean ? make_double(env, inc.meanDeg) : make_null(env));
    return obj;
}

napi_value build_raman_solver_js(napi_env env, const optical_fast::raman::SolverOutput& s) {
    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "generated", make_double_array(env, s.generated));
    set_prop(env, obj, "detected", make_double_array(env, s.detected));
    set_prop(env, obj, "depth", make_double_array(env, s.depth));
    set_prop(env, obj, "target", make_double(env, s.target));
    set_prop(env, obj, "elasticPower", make_double(env, s.elasticPower));
    set_prop(env, obj, "elasticStandardError", make_double(env, s.elasticStandardError));
    set_prop(env, obj, "targetStandardError", make_double(env, s.targetStandardError));
    set_prop(env, obj, "standardErrors", make_double_array(env, s.standardErrors));
    set_prop(env, obj, "tissueSteps", make_double(env, double(s.tissueSteps)));
    set_prop(env, obj, "pumpSplits", make_double(env, double(s.pumpSplits)));
    set_prop(env, obj, "edgeLosses", make_double(env, double(s.edgeLosses)));
    set_prop(env, obj, "entries", make_double(env, double(s.entries)));
    set_prop(env, obj, "histories", make_double(env, double(s.histories)));
    set_prop(env, obj, "internalRoulette", make_double(env, double(s.internalRoulette)));
    set_prop(env, obj, "truncated", make_double(env, double(s.truncated)));
    if (s.laserIncidence.present)
        set_prop(env, obj, "laserIncidence", build_incidence_js(env, s.laserIncidence));
    if (s.stokesIncidence.present)
        set_prop(env, obj, "stokesIncidence", build_incidence_js(env, s.stokesIncidence));
    if (s.hasOmissions) {
        napi_value arr;
        napi_create_array_with_length(env, s.omissions.size(), &arr);
        for (size_t i = 0; i < s.omissions.size(); i++) {
            napi_value row;
            napi_create_object(env, &row);
            set_prop(env, row, "elasticPower", make_double(env, s.omissions[i].elasticPower));
            set_prop(env, row, "detected", make_double(env, s.omissions[i].detected));
            set_prop(env, row, "peaks", make_double_array(env, s.omissions[i].peaks));
            napi_set_element(env, arr, uint32_t(i), row);
        }
        set_prop(env, obj, "omissions", arr);
    }
    if (s.glass.present) {
        napi_value gobj;
        napi_create_object(env, &gobj);
        set_prop(env, gobj, "nx", make_int32(env, s.glass.nx));
        set_prop(env, gobj, "nz", make_int32(env, s.glass.nz));
        napi_value oarr;
        napi_create_array_with_length(env, s.glass.optics.size(), &oarr);
        for (size_t i = 0; i < s.glass.optics.size(); i++) {
            const auto& op = s.glass.optics[i];
            napi_value oobj;
            napi_create_object(env, &oobj);
            set_prop(env, oobj, "object", make_int32(env, op.object));
            set_prop(env, oobj, "pumpTrackWmm", make_double(env, op.pumpTrackWmm));
            napi_value barr;
            napi_create_array_with_length(env, op.bands.size(), &barr);
            for (size_t k = 0; k < op.bands.size(); k++) {
                const auto& b = op.bands[k];
                napi_value bobj;
                napi_create_object(env, &bobj);
                set_prop(env, bobj, "generatedPerCoefficient", make_double(env, b.generatedPerCoefficient));
                set_prop(env, bobj, "detectedPerCoefficient", make_double(env, b.detectedPerCoefficient));
                set_prop(env, bobj, "standardErrorPerCoefficient",
                         b.hasSE ? make_double(env, b.standardErrorPerCoefficient) : make_null(env));
                set_prop(env, bobj, "efficiencyStandardError",
                         b.hasEffSE ? make_double(env, b.efficiencyStandardError) : make_null(env));
                napi_set_element(env, barr, uint32_t(k), bobj);
            }
            set_prop(env, oobj, "bands", barr);
            napi_set_element(env, oarr, uint32_t(i), oobj);
        }
        set_prop(env, gobj, "optics", oarr);
        set_prop(env, obj, "glass", gobj);
    }
    {
        napi_value earr;
        napi_create_array_with_length(env, s.efficiencyErrors.size(), &earr);
        for (size_t i = 0; i < s.efficiencyErrors.size(); i++) {
            napi_set_element(env, earr, uint32_t(i),
                             s.hasEfficiencyError[i] ? make_double(env, s.efficiencyErrors[i]) : make_null(env));
        }
        set_prop(env, obj, "efficiencyErrors", earr);
    }
    if (s.fiber.present) {
        napi_value fobj = build_fiber_budget_js(env, s.fiber.total);
        set_prop(env, fobj, "couplingStandardError",
                 s.fiber.hasCouplingSE ? make_double(env, s.fiber.couplingStandardError) : make_null(env));
        napi_value parr;
        napi_create_array_with_length(env, s.fiber.peaks.size(), &parr);
        for (size_t i = 0; i < s.fiber.peaks.size(); i++)
            napi_set_element(env, parr, uint32_t(i), build_fiber_budget_js(env, s.fiber.peaks[i]));
        set_prop(env, fobj, "peaks", parr);
        set_prop(env, obj, "fiber", fobj);
    }
    if (s.hasPaths) {
        napi_value parr;
        napi_create_array_with_length(env, s.paths.size(), &parr);
        for (size_t i = 0; i < s.paths.size(); i++) {
            const auto& p = s.paths[i];
            napi_value pobj;
            napi_create_object(env, &pobj);
            set_prop(env, pobj, "type", make_string(env, p.type));
            set_prop(env, pobj, "wavelength", make_double(env, p.wavelength));
            const size_t npts = p.xyz.size() / 3;
            napi_value pts;
            napi_create_array_with_length(env, npts, &pts);
            for (size_t k = 0; k < npts; k++) {
                napi_value v;
                napi_create_array_with_length(env, 3, &v);
                napi_set_element(env, v, 0, make_double(env, p.xyz[3 * k]));
                napi_set_element(env, v, 1, make_double(env, p.xyz[3 * k + 1]));
                napi_set_element(env, v, 2, make_double(env, p.xyz[3 * k + 2]));
                napi_set_element(env, pts, uint32_t(k), v);
            }
            set_prop(env, pobj, "points", pts);
            napi_set_element(env, parr, uint32_t(i), pobj);
        }
        set_prop(env, obj, "paths", parr);
    }
    if (s.hasAcceptedPackets)
        set_prop(env, obj, "acceptedPackets", make_double(env, double(s.acceptedPackets)));
    if (s.hasMaps) {
        napi_value mobj;
        napi_create_object(env, &mobj);
        set_prop(env, mobj, "excitation", make_double_array(env, s.mapExcitation));
        set_prop(env, mobj, "origin", make_double_array(env, s.mapOrigin));
        if (s.hasCollectionMap)
            set_prop(env, mobj, "collection", make_double_array(env, s.mapCollection));
        set_prop(env, obj, "maps", mobj);
    }
    set_prop(env, obj, "ms", make_double(env, s.ms));
    return obj;
}

napi_value build_raman_js(napi_env env, const optical_fast::raman::RamanOutput& r) {
    napi_value obj;
    napi_create_object(env, &obj);
    set_prop(env, obj, "threads", make_int32(env, int32_t(r.threads)));
    set_prop(env, obj, "batches", make_int32(env, r.batchesCount));
    napi_value gl;
    napi_get_boolean(env, r.guidedLaunch, &gl);
    set_prop(env, obj, "guidedLaunch", gl);
    set_prop(env, obj, "inputPower", make_double(env, r.inputPower));
    set_prop(env, obj, "xEdges", make_double_array(env, r.xEdges));
    set_prop(env, obj, "zEdges", make_double_array(env, r.zEdges));
    set_prop(env, obj, "layerAt", make_int_array(env, r.layerAt));
    napi_value fc_arr;
    napi_create_array_with_length(env, r.fiberCores.size(), &fc_arr);
    for (size_t i = 0; i < r.fiberCores.size(); i++) {
        napi_value c;
        napi_create_object(env, &c);
        set_prop(env, c, "object", make_int32(env, r.fiberCores[i].object));
        set_prop(env, c, "diameterUm", make_double(env, r.fiberCores[i].diameterUm));
        set_prop(env, c, "na", make_double(env, r.fiberCores[i].na));
        set_prop(env, c, "coreIndex", make_double(env, r.fiberCores[i].coreIndex));
        napi_set_element(env, fc_arr, uint32_t(i), c);
    }
    set_prop(env, obj, "fiberCores", fc_arr);
    if (r.adjoint.present)
        set_prop(env, obj, "adjoint", build_raman_solver_js(env, r.adjoint));
    if (r.forward.present)
        set_prop(env, obj, "forward", build_raman_solver_js(env, r.forward));
    set_prop(env, obj, "physicalMs", make_double(env, r.physicalMs));
    return obj;
}

struct TraceJob {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    std::shared_ptr<optical_fast::FastNscEngine> engine;
    std::string raman_settings;
    optical_fast::raman::RamanOutput raman_out;
    bool beam_enabled = false;
    bool full = false;
    optical_fast::SummaryOutput summary;
    optical_fast::FullOutput full_out;
    std::string error;
};

void execute_trace_job(napi_env, void* data) {
    auto* job = static_cast<TraceJob*>(data);
    try {
        if (!job->raman_settings.empty()) {
            job->raman_out = job->engine->trace_raman_native(job->raman_settings);
        } else if (job->full) {
            job->full_out = job->engine->trace_full(job->beam_enabled);
        } else {
            job->summary = job->engine->trace_summary(job->beam_enabled);
        }
    } catch (const std::exception& e) {
        job->error = e.what();
    } catch (...) {
        job->error = "Unknown native trace error";
    }
}

void complete_trace_job(napi_env env, napi_status status, void* data) {
    std::unique_ptr<TraceJob> job(static_cast<TraceJob*>(data));
    if (status != napi_ok || !job->error.empty()) {
        napi_value err_msg = make_string(env, job->error.empty() ? "Native trace cancelled" : job->error);
        napi_value err;
        napi_create_error(env, nullptr, err_msg, &err);
        napi_reject_deferred(env, job->deferred, err);
    } else {
        napi_value res;
        if (!job->raman_settings.empty()) res = build_raman_js(env, job->raman_out);
        else res = job->full ? build_full_js(env, job->full_out) : build_summary_js(env, job->summary);
        napi_resolve_deferred(env, job->deferred, res);
    }
    napi_delete_async_work(env, job->work);
}

template<bool Raman>
napi_value nscTraceAsync(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < (Raman ? 2 : 3)) return throw_err(env, "Missing NSC trace arguments");
    double id_d = 0;
    napi_get_value_double(env, args[0], &id_d);
    auto eng = find_engine(uint64_t(id_d));
    if (!eng) return throw_err(env, "Invalid optical scene handle");
    auto job = std::make_unique<TraceJob>();
    job->engine = std::move(eng);
    if constexpr (Raman) {
        job->raman_settings = get_utf8_string(env, args[1]);
        if (job->raman_settings.empty()) return throw_err(env, "Missing Raman settings");
    } else {
        napi_get_value_bool(env, args[1], &job->beam_enabled);
        napi_get_value_bool(env, args[2], &job->full);
    }

    napi_value promise;
    napi_create_promise(env, &job->deferred, &promise);
    napi_value resource_name = make_string(env, "owb_nsc_trace");
    napi_create_async_work(env, nullptr, resource_name, execute_trace_job, complete_trace_job, job.get(), &job->work);
    napi_queue_async_work(env, job->work);
    job.release();
    return promise;
}

struct LiveTraceJob {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    std::shared_ptr<optical_fast::FastNscEngine> engine;
    bool want_detector = true;
    int max_path_rays = 120;
    int max_grid_size = 128;
    optical_fast::LiveOutput live_out;
    std::string error;
};

void execute_live_job(napi_env, void* data) {
    auto* job = static_cast<LiveTraceJob*>(data);
    try {
        job->live_out = job->engine->trace_live(job->want_detector, job->max_path_rays, job->max_grid_size);
    } catch (const std::exception& e) {
        job->error = e.what();
    } catch (...) {
        job->error = "Unknown native live trace error";
    }
}

void complete_live_job(napi_env env, napi_status status, void* data) {
    std::unique_ptr<LiveTraceJob> job(static_cast<LiveTraceJob*>(data));
    if (status != napi_ok || !job->error.empty()) {
        napi_value err_msg = make_string(env, job->error.empty() ? "Native live trace cancelled" : job->error);
        napi_value err;
        napi_create_error(env, nullptr, err_msg, &err);
        napi_reject_deferred(env, job->deferred, err);
    } else {
        napi_value res = build_live_js(env, job->live_out);
        napi_resolve_deferred(env, job->deferred, res);
    }
    napi_delete_async_work(env, job->work);
}

napi_value nscTraceLiveAsync(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value args[4];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < 4) return throw_err(env, "nscTraceLive(handle, wantDetector, maxPathRays, maxGridSize) requires 4 arguments");
    double id_d = 0;
    napi_get_value_double(env, args[0], &id_d);
    auto eng = find_engine(uint64_t(id_d));
    if (!eng) return throw_err(env, "Invalid optical scene handle");
    bool want_detector = true;
    int32_t max_path_rays = 120;
    int32_t max_grid_size = 128;
    napi_get_value_bool(env, args[1], &want_detector);
    napi_get_value_int32(env, args[2], &max_path_rays);
    napi_get_value_int32(env, args[3], &max_grid_size);

    auto job = std::make_unique<LiveTraceJob>();
    job->engine = std::move(eng);
    job->want_detector = want_detector;
    job->max_path_rays = max_path_rays;
    job->max_grid_size = max_grid_size;

    napi_value promise;
    napi_create_promise(env, &job->deferred, &promise);
    napi_value resource_name = make_string(env, "owb_nsc_trace_live");
    napi_create_async_work(env, nullptr, resource_name, execute_live_job, complete_live_job, job.get(), &job->work);
    napi_queue_async_work(env, job->work);
    job.release();
    return promise;
}

napi_value get_prop(napi_env env, napi_value obj, const char* key) {
    napi_value out;
    napi_get_named_property(env, obj, key, &out);
    return out;
}

double get_double_prop(napi_env env, napi_value obj, const char* key) {
    double v = 0.0;
    napi_get_value_double(env, get_prop(env, obj, key), &v);
    return v;
}

int32_t get_int_prop(napi_env env, napi_value obj, const char* key) {
    int32_t v = 0;
    napi_get_value_int32(env, get_prop(env, obj, key), &v);
    return v;
}

bool get_bool_prop(napi_env env, napi_value obj, const char* key) {
    bool v = false;
    napi_get_value_bool(env, get_prop(env, obj, key), &v);
    return v;
}

napi_value make_double_or_null(napi_env env, double v) {
    return std::isfinite(v) ? make_double(env, v) : make_null(env);
}

optical_seq::SeqSystem parse_seq_system(napi_env env, napi_value obj) {
    optical_seq::SeqSystem sys;
    sys.primary_wl = get_int_prop(env, obj, "primaryWl");
    sys.field_type = get_int_prop(env, obj, "fieldType");
    sys.sys_ap_type = static_cast<optical_seq::SysApType>(get_int_prop(env, obj, "sysApType"));
    sys.sys_ap_value = get_double_prop(env, obj, "sysApValue");
    sys.centered = get_bool_prop(env, obj, "centered");
    sys.stop_index = get_int_prop(env, obj, "stopIndex");
    sys.mirror_count = get_int_prop(env, obj, "mirrorCount");
    sys.max_field = get_double_prop(env, obj, "maxField");
    sys.unit_scale = get_double_prop(env, obj, "unitScale");

    // wavelengths
    napi_value wls = get_prop(env, obj, "wavelengths");
    uint32_t nw = 0;
    napi_get_array_length(env, wls, &nw);
    sys.wavelengths.resize(nw);
    for (uint32_t i = 0; i < nw; ++i) {
        napi_value row;
        napi_get_element(env, wls, i, &row);
        sys.wavelengths[i].value = get_double_prop(env, row, "value");
        sys.wavelengths[i].weight = get_double_prop(env, row, "weight");
    }

    // fields
    napi_value flds = get_prop(env, obj, "fields");
    uint32_t nf = 0;
    napi_get_array_length(env, flds, &nf);
    sys.fields.resize(nf);
    for (uint32_t i = 0; i < nf; ++i) {
        napi_value row;
        napi_get_element(env, flds, i, &row);
        sys.fields[i].x = get_double_prop(env, row, "x");
        sys.fields[i].y = get_double_prop(env, row, "y");
        sys.fields[i].weight = get_double_prop(env, row, "weight");
    }

    // surfaces
    napi_value surfs = get_prop(env, obj, "surfaces");
    uint32_t ns = 0;
    napi_get_array_length(env, surfs, &ns);
    sys.surfaces.resize(ns);
    for (uint32_t i = 0; i < ns; ++i) {
        napi_value row;
        napi_get_element(env, surfs, i, &row);
        auto& s = sys.surfaces[i];
        s.original_index = get_int_prop(env, row, "originalIndex");
        s.type = static_cast<optical_seq::SurfType>(get_int_prop(env, row, "type"));
        s.radius = get_double_prop(env, row, "radius");
        s.conic = get_double_prop(env, row, "conic");
        s.thickness = get_double_prop(env, row, "thickness");
        s.semi_diameter = get_double_prop(env, row, "semiDiameter");
        s.is_stop = get_bool_prop(env, row, "isStop");
        s.is_mirror = get_bool_prop(env, row, "isMirror");
        s.material_name = get_utf8_string(env, get_prop(env, row, "material"));
        s.ap_type = static_cast<optical_seq::ApType>(get_int_prop(env, row, "apType"));
        s.ap_p0 = get_double_prop(env, row, "apP0");
        s.ap_p1 = get_double_prop(env, row, "apP1");
        s.tol = get_double_prop(env, row, "tol");
        s.max_iter = get_int_prop(env, row, "maxIter");

        napi_value orig = get_prop(env, row, "origin");
        napi_value ox, oy, oz;
        napi_get_element(env, orig, 0, &ox);
        napi_get_element(env, orig, 1, &oy);
        napi_get_element(env, orig, 2, &oz);
        napi_get_value_double(env, ox, &s.origin.x);
        napi_get_value_double(env, oy, &s.origin.y);
        napi_get_value_double(env, oz, &s.origin.z);

        napi_value rmat = get_prop(env, row, "R");
        for (uint32_t k = 0; k < 9; ++k) {
            napi_value rv;
            napi_get_element(env, rmat, k, &rv);
            napi_get_value_double(env, rv, &s.R.m[k]);
        }
        s.identity_R = optical_seq::is_identity(s.R);

        napi_value npost = get_prop(env, row, "nPost");
        s.n_post.resize(nw);
        for (uint32_t k = 0; k < nw; ++k) {
            napi_value nv;
            napi_get_element(env, npost, k, &nv);
            napi_get_value_double(env, nv, &s.n_post[k]);
        }

        if (s.type == optical_seq::SurfType::EvenAsphere || s.type == optical_seq::SurfType::OddAsphere) {
            napi_value coeffs = get_prop(env, row, "coeffs");
            uint32_t nc = 0;
            napi_get_array_length(env, coeffs, &nc);
            s.n_coeffs = int(std::min<uint32_t>(nc, 16));
            for (int k = 0; k < s.n_coeffs; ++k) {
                napi_value cv;
                napi_get_element(env, coeffs, uint32_t(k), &cv);
                napi_get_value_double(env, cv, &s.coeffs[k]);
            }
        } else if (s.type == optical_seq::SurfType::Irregular) {
            s.rmax = get_double_prop(env, row, "rmax");
            s.zs = get_double_prop(env, row, "zs");
            s.za = get_double_prop(env, row, "za");
            s.zc = get_double_prop(env, row, "zc");
            const double th = get_double_prop(env, row, "theta") * (optical_seq::PI / 180.0);
            s.sin_theta = std::sin(th);
            s.cos_theta = std::cos(th);
        }
    }
    return sys;
}

napi_value make_metrics_js(napi_env env, const optical_seq::SpotStats& st, const optical_seq::ParaxialData& parax, bool include_residuals) {
    napi_value m;
    napi_create_object(env, &m);
    set_prop(env, m, "rms", make_double_or_null(env, st.rms));
    set_prop(env, m, "geometricRadius", make_double_or_null(env, st.geometric_radius));
    napi_value cent;
    napi_create_array_with_length(env, 2, &cent);
    napi_set_element(env, cent, 0, make_double_or_null(env, st.cx));
    napi_set_element(env, cent, 1, make_double_or_null(env, st.cy));
    set_prop(env, m, "centroid", cent);
    set_prop(env, m, "launched", make_int32(env, st.launched));
    set_prop(env, m, "lost", make_int32(env, st.lost));
    set_prop(env, m, "encircled80", make_double_or_null(env, st.encircled80));
    set_prop(env, m, "efl", parax.has_efl ? make_double_or_null(env, parax.efl) : make_null(env));
    set_prop(env, m, "bfl", parax.has_efl ? make_double_or_null(env, parax.bfl) : make_null(env));
    set_prop(env, m, "fno", (parax.has_efl && parax.has_fno) ? make_double_or_null(env, parax.fno) : make_null(env));
    if (include_residuals) {
        napi_value res_arr;
        napi_create_array_with_length(env, st.residuals.size(), &res_arr);
        for (size_t i = 0; i < st.residuals.size(); ++i) {
            napi_set_element(env, res_arr, uint32_t(i), make_double(env, st.residuals[i]));
        }
        set_prop(env, m, "residuals", res_arr);
        napi_value lost_arr;
        napi_create_array_with_length(env, st.lost_rays.size(), &lost_arr);
        for (size_t i = 0; i < st.lost_rays.size(); ++i) {
            napi_set_element(env, lost_arr, uint32_t(i), make_int32(env, st.lost_rays[i]));
        }
        set_prop(env, m, "lostRays", lost_arr);
    }
    return m;
}

napi_value build_seq_merit_js(napi_env env, const optical_seq::MeritOutput& res, bool residuals) {
    napi_value root;
    napi_create_object(env, &root);
    napi_value flds;
    napi_create_array_with_length(env, res.fields.size(), &flds);
    for (size_t i = 0; i < res.fields.size(); ++i) {
        const auto& fm = res.fields[i];
        napi_value fobj;
        napi_create_object(env, &fobj);
        set_prop(env, fobj, "field", make_int32(env, fm.field));
        set_prop(env, fobj, "metrics", make_metrics_js(env, fm.stats, res.parax, residuals));
        napi_value spts;
        napi_create_array_with_length(env, fm.spots.size(), &spts);
        for (size_t j = 0; j < fm.spots.size(); ++j) {
            const auto& sp = fm.spots[j];
            napi_value so;
            napi_create_object(env, &so);
            set_prop(env, so, "wavelength", make_double(env, sp.wavelength));
            set_prop(env, so, "weight", make_double(env, sp.weight));
            set_prop(env, so, "launched", make_int32(env, sp.launched));
            set_prop(env, so, "lost", make_int32(env, sp.lost));
            if (sp.has_transmission) {
                set_prop(env, so, "pupilTransmission", make_double(env, sp.pupil_transmission));
            }
            napi_set_element(env, spts, uint32_t(j), so);
        }
        set_prop(env, fobj, "spots", spts);
        napi_set_element(env, flds, uint32_t(i), fobj);
    }
    set_prop(env, root, "fields", flds);
    set_prop(env, root, "elapsedMs", make_double(env, res.elapsed_ms));
    return root;
}

napi_value build_seq_trace_full_js(napi_env env, const optical_seq::FullTraceOutput& res) {
    napi_value root;
    napi_create_object(env, &root);

    // spots
    napi_value spts;
    napi_create_array_with_length(env, res.spots.size(), &spts);
    for (size_t i = 0; i < res.spots.size(); ++i) {
        const auto& sp = res.spots[i];
        napi_value so, pts;
        napi_create_object(env, &so);
        set_prop(env, so, "wavelength", make_double(env, sp.wavelength));
        set_prop(env, so, "weight", make_double(env, sp.weight));
        set_prop(env, so, "launched", make_int32(env, sp.launched));
        set_prop(env, so, "lost", make_int32(env, sp.lost));
        napi_create_array_with_length(env, sp.pts_x.size(), &pts);
        for (size_t j = 0; j < sp.pts_x.size(); ++j) {
            napi_value pair;
            napi_create_array_with_length(env, 2, &pair);
            napi_set_element(env, pair, 0, make_double_or_null(env, sp.pts_x[j]));
            napi_set_element(env, pair, 1, make_double_or_null(env, sp.pts_y[j]));
            napi_set_element(env, pts, uint32_t(j), pair);
        }
        set_prop(env, so, "points", pts);
        napi_set_element(env, spts, uint32_t(i), so);
    }
    set_prop(env, root, "spots", spts);

    // paths
    napi_value paths;
    napi_create_array_with_length(env, res.paths.size(), &paths);
    for (size_t i = 0; i < res.paths.size(); ++i) {
        const auto& pr = res.paths[i];
        napi_value po, pts;
        napi_create_object(env, &po);
        set_prop(env, po, "wavelength", make_double(env, pr.wavelength));
        napi_create_array_with_length(env, pr.points.size(), &pts);
        for (size_t j = 0; j < pr.points.size(); ++j) {
            napi_value p3;
            napi_create_array_with_length(env, 3, &p3);
            napi_set_element(env, p3, 0, make_double_or_null(env, pr.points[j].x));
            napi_set_element(env, p3, 1, make_double_or_null(env, pr.points[j].y));
            napi_set_element(env, p3, 2, make_double_or_null(env, pr.points[j].z));
            napi_set_element(env, pts, uint32_t(j), p3);
        }
        set_prop(env, po, "points", pts);
        napi_set_element(env, paths, uint32_t(i), po);
    }
    set_prop(env, root, "paths", paths);

    // surfaces
    napi_value surfs;
    napi_create_array_with_length(env, res.surfaces.size(), &surfs);
    for (size_t i = 0; i < res.surfaces.size(); ++i) {
        const auto& sr = res.surfaces[i];
        napi_value so, vtx, pts;
        napi_create_object(env, &so);
        set_prop(env, so, "surface", make_int32(env, sr.surface));
        set_prop(env, so, "material", make_string(env, sr.material));
        napi_value stop_val;
        napi_get_boolean(env, sr.stop, &stop_val);
        set_prop(env, so, "stop", stop_val);
        napi_create_array_with_length(env, 3, &vtx);
        napi_set_element(env, vtx, 0, make_double_or_null(env, sr.vertex.x));
        napi_set_element(env, vtx, 1, make_double_or_null(env, sr.vertex.y));
        napi_set_element(env, vtx, 2, make_double_or_null(env, sr.vertex.z));
        set_prop(env, so, "vertex", vtx);
        napi_create_array_with_length(env, sr.points.size(), &pts);
        for (size_t j = 0; j < sr.points.size(); ++j) {
            napi_value p3;
            napi_create_array_with_length(env, 3, &p3);
            napi_set_element(env, p3, 0, make_double_or_null(env, sr.points[j].x));
            napi_set_element(env, p3, 1, make_double_or_null(env, sr.points[j].y));
            napi_set_element(env, p3, 2, make_double_or_null(env, sr.points[j].z));
            napi_set_element(env, pts, uint32_t(j), p3);
        }
        set_prop(env, so, "points", pts);
        napi_set_element(env, surfs, uint32_t(i), so);
    }
    set_prop(env, root, "surfaces", surfs);

    // metrics
    set_prop(env, root, "metrics", make_metrics_js(env, res.stats, res.parax, false));

    // fans
    napi_value fans;
    napi_create_array_with_length(env, res.fans.size(), &fans);
    for (size_t i = 0; i < res.fans.size(); ++i) {
        const auto& fn = res.fans[i];
        napi_value fo, pup, vals;
        napi_create_object(env, &fo);
        set_prop(env, fo, "wavelength", make_double(env, fn.wavelength));
        set_prop(env, fo, "axis", make_string(env, fn.is_y ? "y" : "x"));
        napi_create_array_with_length(env, fn.pupil.size(), &pup);
        napi_create_array_with_length(env, fn.values.size(), &vals);
        for (size_t j = 0; j < fn.pupil.size(); ++j) {
            napi_set_element(env, pup, uint32_t(j), make_double(env, fn.pupil[j]));
            napi_set_element(env, vals, uint32_t(j), make_double_or_null(env, fn.values[j]));
        }
        set_prop(env, fo, "pupil", pup);
        set_prop(env, fo, "values", vals);
        napi_set_element(env, fans, uint32_t(i), fo);
    }
    set_prop(env, root, "fans", fans);

    // encircled
    const size_t nr = res.stats.sorted_radii.size();
    const size_t step = std::max<size_t>(1, nr / 200);
    const size_t count = (nr + step - 1) / step;
    napi_value enc, rad_a, frac_a;
    napi_create_object(env, &enc);
    napi_create_array_with_length(env, count, &rad_a);
    napi_create_array_with_length(env, count, &frac_a);
    for (size_t idx = 0, i = 0; i < nr; i += step, ++idx) {
        napi_set_element(env, rad_a, uint32_t(idx), make_double_or_null(env, res.stats.sorted_radii[i]));
        napi_set_element(env, frac_a, uint32_t(idx), make_double_or_null(env, res.stats.cum_weights[i]));
    }
    set_prop(env, enc, "radius", rad_a);
    set_prop(env, enc, "fraction", frac_a);
    set_prop(env, root, "encircled", enc);

    set_prop(env, root, "elapsedMs", make_double(env, res.elapsed_ms));
    set_prop(env, root, "field", make_int32(env, res.field));
    set_prop(env, root, "rings", make_int32(env, res.rings));
    return root;
}

napi_value seqMerit(napi_env env, napi_callback_info info) {
    size_t argc = 6;
    napi_value args[6];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < 6) return throw_err(env, "seqMerit(sys, fields, rings, gaussian, arms, residuals) requires 6 arguments");
    try {
        auto sys = parse_seq_system(env, args[0]);
        uint32_t nf = 0;
        napi_get_array_length(env, args[1], &nf);
        std::vector<int> field_indices(nf);
        for (uint32_t i = 0; i < nf; ++i) {
            napi_value fv;
            napi_get_element(env, args[1], i, &fv);
            napi_get_value_int32(env, fv, &field_indices[i]);
        }
        int32_t rings = 8, arms = 12;
        bool gaussian = false, residuals = false;
        napi_get_value_int32(env, args[2], &rings);
        napi_get_value_bool(env, args[3], &gaussian);
        napi_get_value_int32(env, args[4], &arms);
        napi_get_value_bool(env, args[5], &residuals);

        auto res = optical_seq::run_seq_merit(sys, field_indices, rings, gaussian, arms, residuals);
        return build_seq_merit_js(env, res, residuals);
    } catch (const std::exception& e) {
        return throw_err(env, e.what());
    }
}

napi_value seqTraceFull(napi_env env, napi_callback_info info) {
    size_t argc = 3;
    napi_value args[3];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < 3) return throw_err(env, "seqTraceFull(sys, field, rings) requires 3 arguments");
    try {
        auto sys = parse_seq_system(env, args[0]);
        int32_t field = 0, rings = 8;
        napi_get_value_int32(env, args[1], &field);
        napi_get_value_int32(env, args[2], &rings);
        auto res = optical_seq::run_seq_trace_full(sys, field, rings);
        return build_seq_trace_full_js(env, res);
    } catch (const std::exception& e) {
        return throw_err(env, e.what());
    }
}

struct SeqCancelBox {
    std::shared_ptr<std::atomic<bool>> flag;
};

void seq_cancel_finalizer(napi_env, void* data, void*) {
    delete static_cast<SeqCancelBox*>(data);
}

napi_value seqCreateCancel(napi_env env, napi_callback_info) {
    auto* box = new SeqCancelBox{std::make_shared<std::atomic<bool>>(false)};
    napi_value ext;
    napi_create_external(env, box, seq_cancel_finalizer, nullptr, &ext);
    return ext;
}

napi_value seqCancel(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value args[1];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc >= 1) {
        void* data = nullptr;
        if (napi_get_value_external(env, args[0], &data) == napi_ok && data) {
            static_cast<SeqCancelBox*>(data)->flag->store(true, std::memory_order_relaxed);
        }
    }
    napi_value undef;
    napi_get_undefined(env, &undef);
    return undef;
}

struct SeqMeritWork {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    optical_seq::SeqSystem sys;
    std::vector<int> field_indices;
    int rings = 8;
    bool gaussian = false;
    int arms = 12;
    bool residuals = false;
    std::shared_ptr<std::atomic<bool>> cancel;
    optical_seq::MeritOutput result;
    std::string error;
};

void seq_merit_execute(napi_env, void* data) {
    auto* w = static_cast<SeqMeritWork*>(data);
    try {
        w->result = optical_seq::run_seq_merit(
            w->sys, w->field_indices, w->rings, w->gaussian, w->arms, w->residuals,
            w->cancel ? w->cancel.get() : nullptr);
    } catch (const std::exception& e) {
        w->error = e.what();
    }
}

void seq_merit_complete(napi_env env, napi_status status, void* data) {
    std::unique_ptr<SeqMeritWork> w(static_cast<SeqMeritWork*>(data));
    if (status != napi_ok || !w->error.empty()) {
        napi_value msg = make_string(env, w->error.empty() ? "Async sequential merit failed" : w->error);
        napi_value err;
        napi_create_error(env, nullptr, msg, &err);
        napi_reject_deferred(env, w->deferred, err);
    } else {
        napi_value out = build_seq_merit_js(env, w->result, w->residuals);
        napi_resolve_deferred(env, w->deferred, out);
    }
    napi_delete_async_work(env, w->work);
}

napi_value seqMeritAsync(napi_env env, napi_callback_info info) {
    size_t argc = 7;
    napi_value args[7];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < 6) return throw_err(env, "seqMeritAsync(sys, fields, rings, gaussian, arms, residuals, [cancel]) requires 6+ arguments");
    try {
        auto w = std::make_unique<SeqMeritWork>();
        w->sys = parse_seq_system(env, args[0]);
        uint32_t nf = 0;
        napi_get_array_length(env, args[1], &nf);
        w->field_indices.resize(nf);
        for (uint32_t i = 0; i < nf; ++i) {
            napi_value fv;
            napi_get_element(env, args[1], i, &fv);
            napi_get_value_int32(env, fv, &w->field_indices[i]);
        }
        int32_t rings = 8, arms = 12;
        napi_get_value_int32(env, args[2], &rings);
        napi_get_value_bool(env, args[3], &w->gaussian);
        napi_get_value_int32(env, args[4], &arms);
        napi_get_value_bool(env, args[5], &w->residuals);
        w->rings = rings;
        w->arms = arms;
        if (argc >= 7) {
            void* ext = nullptr;
            if (napi_get_value_external(env, args[6], &ext) == napi_ok && ext) {
                w->cancel = static_cast<SeqCancelBox*>(ext)->flag;
            }
        }
        napi_value promise;
        napi_create_promise(env, &w->deferred, &promise);
        napi_value resource_name = make_string(env, "owb_seq_merit");
        auto* raw = w.release();
        napi_create_async_work(env, nullptr, resource_name, seq_merit_execute, seq_merit_complete, raw, &raw->work);
        napi_queue_async_work(env, raw->work);
        return promise;
    } catch (const std::exception& e) {
        return throw_err(env, e.what());
    }
}

struct SeqFullWork {
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
    optical_seq::SeqSystem sys;
    int field = 0;
    int rings = 8;
    std::shared_ptr<std::atomic<bool>> cancel;
    optical_seq::FullTraceOutput result;
    std::string error;
};

void seq_full_execute(napi_env, void* data) {
    auto* w = static_cast<SeqFullWork*>(data);
    try {
        w->result = optical_seq::run_seq_trace_full(
            w->sys, w->field, w->rings, w->cancel ? w->cancel.get() : nullptr);
    } catch (const std::exception& e) {
        w->error = e.what();
    }
}

void seq_full_complete(napi_env env, napi_status status, void* data) {
    std::unique_ptr<SeqFullWork> w(static_cast<SeqFullWork*>(data));
    if (status != napi_ok || !w->error.empty()) {
        napi_value msg = make_string(env, w->error.empty() ? "Async sequential trace failed" : w->error);
        napi_value err;
        napi_create_error(env, nullptr, msg, &err);
        napi_reject_deferred(env, w->deferred, err);
    } else {
        napi_value out = build_seq_trace_full_js(env, w->result);
        napi_resolve_deferred(env, w->deferred, out);
    }
    napi_delete_async_work(env, w->work);
}

napi_value seqTraceFullAsync(napi_env env, napi_callback_info info) {
    size_t argc = 4;
    napi_value args[4];
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    if (argc < 3) return throw_err(env, "seqTraceFullAsync(sys, field, rings, [cancel]) requires 3+ arguments");
    try {
        auto w = std::make_unique<SeqFullWork>();
        w->sys = parse_seq_system(env, args[0]);
        int32_t field = 0, rings = 8;
        napi_get_value_int32(env, args[1], &field);
        napi_get_value_int32(env, args[2], &rings);
        w->field = field;
        w->rings = rings;
        if (argc >= 4) {
            void* ext = nullptr;
            if (napi_get_value_external(env, args[3], &ext) == napi_ok && ext) {
                w->cancel = static_cast<SeqCancelBox*>(ext)->flag;
            }
        }
        napi_value promise;
        napi_create_promise(env, &w->deferred, &promise);
        napi_value resource_name = make_string(env, "owb_seq_trace_full");
        auto* raw = w.release();
        napi_create_async_work(env, nullptr, resource_name, seq_full_execute, seq_full_complete, raw, &raw->work);
        napi_queue_async_work(env, raw->work);
        return promise;
    } catch (const std::exception& e) {
        return throw_err(env, e.what());
    }
}

napi_value init(napi_env env, napi_value exports) {
    napi_property_descriptor props[] = {
        {"nscCreate", nullptr, nscCreate, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"nscReload", nullptr, nscReload, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"nscDestroy", nullptr, nscDestroy, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"nscCancel", nullptr, nscCancel, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"nscUpdatePlacements", nullptr, nscUpdatePlacements, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"nscUpdateSources", nullptr, nscUpdateSources, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"nscRaman", nullptr, nscTraceAsync<true>, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"nscTrace", nullptr, nscTraceAsync<false>, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"nscTraceLive", nullptr, nscTraceLiveAsync, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"seqMerit", nullptr, seqMerit, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"seqTraceFull", nullptr, seqTraceFull, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"seqCreateCancel", nullptr, seqCreateCancel, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"seqCancel", nullptr, seqCancel, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"seqMeritAsync", nullptr, seqMeritAsync, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"seqTraceFullAsync", nullptr, seqTraceFullAsync, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    napi_define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
    return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, init)

} // namespace
