#pragma once
// Persistent multithreaded native NSC engine for Optical Workbench headless.
// Reuses worker threads, worker scene buffers, and detector grids across traces,
// placement patches, and source re-seeds.
#include "nsc_fast.hpp"
#include "raman.hpp"
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <functional>
#include <memory>
#include <mutex>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace optical_fast {

using Clock = std::chrono::steady_clock;
inline double elapsed_ms(Clock::time_point start) {
    return std::chrono::duration<double, std::milli>(Clock::now() - start).count();
}

class ThreadPool {
    std::mutex mutex;
    std::condition_variable wake, done;
    std::vector<std::thread> workers;
    std::function<void(size_t)> task;
    std::vector<std::exception_ptr> errors;
    size_t epoch = 0, remaining = 0, active = 0;
    bool stop = false;

public:
    explicit ThreadPool(size_t count) : errors(count) {
        try {
            for (size_t index = 0; index < count; index++) {
                workers.emplace_back([this, index] {
                    size_t seen = 0;
                    for (;;) {
                        std::unique_lock<std::mutex> lock(mutex);
                        wake.wait(lock, [&] { return stop || (epoch != seen && index < active); });
                        if (stop) return;
                        seen = epoch;
                        lock.unlock();
                        try {
                            task(index);
                        } catch (...) {
                            errors[index] = std::current_exception();
                        }
                        lock.lock();
                        if (!--remaining) done.notify_one();
                    }
                });
            }
        } catch (...) {
            shutdown();
            throw;
        }
    }
    ~ThreadPool() { shutdown(); }
    void shutdown() {
        {
            std::lock_guard<std::mutex> lock(mutex);
            stop = true;
        }
        wake.notify_all();
        for (auto& w : workers) {
            if (w.joinable()) w.join();
        }
    }
    size_t capacity() const { return workers.size(); }
    void run(size_t count, std::function<void(size_t)> next) {
        if (count < 1 || count > workers.size()) throw std::runtime_error("Invalid active worker count");
        if (count == 1) {
            next(0);
            return;
        }
        {
            std::lock_guard<std::mutex> lock(mutex);
            task = std::move(next);
            std::fill(errors.begin(), errors.end(), nullptr);
            active = count;
            remaining = count;
            ++epoch;
        }
        wake.notify_all();
        std::unique_lock<std::mutex> lock(mutex);
        done.wait(lock, [&] { return remaining == 0; });
        lock.unlock();
        for (auto& err : errors) {
            if (err) std::rethrow_exception(err);
        }
    }
};

struct OutputBuffer {
    std::string name;
    size_t stride = 1;
    std::vector<double> values;
};

struct DetectorSummaryOut {
    int object = 0;
    std::string name;
    uint64_t hits = 0;
    double power = 0.0;
    bool has_centroid = false;
    double cx = 0.0, cy = 0.0;
    bool has_rms = false;
    double rms_radius = 0.0;
    double peak_irradiance = 0.0;
    int nx = 0, ny = 0;
    double width = 0.0, height = 0.0;
    bool has_fiber = false;
    double fiber_accepted = 0.0, fiber_front = 0.0, fiber_not_accepted = 0.0;
    uint64_t fiber_eligible = 0;
};

struct SummaryOutput {
    Metrics metrics;
    std::vector<DetectorSummaryOut> detectors;
    std::vector<UnresolvedRay> unresolved;
    double elapsed_ms = 0.0;
    double physical_ms = 0.0;
    double beam_ms = 0.0;
    double merge_ms = 0.0;
    uint64_t steps = 0;
};

struct FullOutput {
    std::string metadata;
    std::vector<OutputBuffer> buffers;
    double physical_ms = 0.0;
};

struct LiveDetectorOut {
    int object = 0;
    std::string name;
    uint64_t hits = 0;
    double power = 0.0;
    bool has_centroid = false;
    double cx = 0.0, cy = 0.0;
    bool has_rms = false;
    double rms_radius = 0.0;
    double peak_irradiance = 0.0;
    int nx = 0, ny = 0;
    int native_nx = 0, native_ny = 0;
    double width = 0.0, height = 0.0;
    bool has_fiber = false;
    double fiber_accepted = 0.0, fiber_front = 0.0, fiber_not_accepted = 0.0;
    uint64_t fiber_eligible = 0;
    bool has_grid = false;
    std::vector<float> grid;
};

struct LiveOutput {
    Metrics metrics;
    std::vector<LiveDetectorOut> detectors;
    std::vector<UnresolvedRay> unresolved;
    uint32_t ray_count = 0;
    std::vector<float> ray_coords;
    std::vector<uint32_t> ray_offsets;
    std::vector<float> ray_wavelengths;
    double elapsed_ms = 0.0;
    double physical_ms = 0.0;
    double merge_ms = 0.0;
    uint64_t steps = 0;
};

class FastNscEngine {
    optical::Scene scene;
    FastSceneData fast;
    std::unique_ptr<optical::PreparedPhysics> prepared;
    std::vector<optical::Scene> worker_scenes;
    std::vector<optical::Result> pieces;
    optical::Result result;
    ThreadPool pool;
    size_t active_threads = 1;
    uint64_t generation = 0;
    std::atomic<bool> cancelled{false};
    raman::RamanScratch raman_scratch;

    static void validate_scene(const optical::Scene& s) {
        if (s.audit.contains("issues") && !s.audit["issues"].empty())
            throw std::runtime_error("Prepared scene has unresolved audit issues");
        if (s.max_depth < 1 || s.max_depth > 1000 || s.beam_axis < 0 || s.beam_axis > 2)
            throw std::runtime_error("Invalid prepared trace options");
        uint64_t total = 0;
        for (const auto& source : s.sources) {
            if (source.count < 1 || !std::isfinite(source.power) || !(source.power > 0) || source.wavelengths.empty())
                throw std::runtime_error("Invalid prepared source");
            total += uint64_t(source.count);
        }
        if (!total || total > (UINT64_C(1) << 30))
            throw std::runtime_error("A trace must launch between 1 and 1,073,741,824 rays, including all sources and the multiplier");
        for (const auto& detector : s.detectors) {
            if (detector.nx < 1 || detector.ny < 1 || !(detector.width > 0) || !(detector.height > 0))
                throw std::runtime_error("Invalid prepared detector");
        }
        for (const auto& planes : s.beam_planes) {
            if (!std::is_sorted(planes.begin(), planes.end()) ||
                std::any_of(planes.begin(), planes.end(), [](double v) { return !std::isfinite(v); }))
                throw std::runtime_error("Invalid beam sampling planes");
        }
    }

    template <class Moment>
    static void push_moment(std::vector<double>& into, const Moment& m, int dimension) {
        into.push_back(double(m.count));
        into.push_back(m.w);
        into.push_back(m.w * m.w / m.w2);
        for (int i = 0; i < dimension; i++) into.push_back(m.mean[i]);
        for (int i = 0; i < dimension; i++)
            for (int j = i; j < dimension; j++) into.push_back(m.cov(i, j) / m.w);
    }

    static Json descriptor(size_t index, size_t rows, size_t stride) {
        return {{"buffer", index}, {"rows", rows}, {"stride", stride}, {"type", "Float64Array"}};
    }

    void run_trace_core(bool beam_enabled, double& out_physical_ms, double& out_beam_ms, double& out_merge_ms) {
        cancelled.store(false, std::memory_order_relaxed);
        const auto started = Clock::now();
        int rays = 0;
        for (const auto& s : scene.sources) rays += s.count;
        const size_t use_threads = (rays < 256) ? 1 : active_threads;
        pieces.resize(use_threads);
        const bool immediate_beam = rays > 100000;
        const int base_chunk = !scene.grins.empty()
            ? 64
            : std::clamp(rays / int(use_threads * 16), 256, 4096);

        if (use_threads == 1) {
            if (beam_enabled) {
                trace_worker_fast<true>(worker_scenes[0], fast, *prepared, pieces[0], {}, true, immediate_beam, &cancelled);
            } else {
                trace_worker_fast<false>(worker_scenes[0], fast, *prepared, pieces[0], {}, true, immediate_beam, &cancelled);
            }
        } else {
            std::atomic<int> next(0);
            pool.run(use_threads, [&](size_t i) {
                auto claim = [&]() {
                    int first = next.fetch_add(base_chunk, std::memory_order_relaxed);
                    int cnt = std::max(0, std::min(base_chunk, rays - first));
                    return optical::RayRange{first, first + cnt};
                };
                if (beam_enabled) {
                    trace_worker_fast<true>(worker_scenes[i], fast, *prepared, pieces[i], claim, true, immediate_beam, &cancelled);
                } else {
                    trace_worker_fast<false>(worker_scenes[i], fast, *prepared, pieces[i], claim, true, immediate_beam, &cancelled);
                }
            });
        }
        out_physical_ms = elapsed_ms(started);

        const auto beam_started = Clock::now();
        if (beam_enabled) {
            auto axes = optical::shared_beam_axes(pieces);
            pool.run(use_threads, [&](size_t i) {
                if (pieces[i].beam.defer_planes) pieces[i].beam.complete_deferred(axes[i]);
                else pieces[i].beam.finalize();
            });
        }
        out_beam_ms = elapsed_ms(beam_started);

        const auto merge_started = Clock::now();
        result.grin_segments.clear();
        result.optical_paths.clear();
        result.paths.clear();
        result.unresolved.clear();
        result.metrics = Metrics{};
        if (beam_enabled) {
            result.beam = optical::BeamCollector(scene.beam_axis, scene.beam_planes);
            result.beam.enabled = true;
        } else {
            result.beam.enabled = false;
            result.beam.crossing_operations = 0;
        }
        for (auto& d : scene.detectors) d.reset();

        if (use_threads == 1) {
            auto& from = pieces[0];
            result.metrics = from.metrics;
            result.metrics.recorded = 0.0;
            result.metrics.compensation[1] = 0.0;
            result.unresolved = std::move(from.unresolved);
            if (beam_enabled) result.beam.merge(from.beam);
            result.grin_segments = std::move(from.grin_segments);
            result.optical_paths = std::move(from.optical_paths);
            result.paths = std::move(from.paths);
            for (size_t di = 0; di < scene.detectors.size(); di++) {
                auto& to = scene.detectors[di];
                auto& d = worker_scenes[0].detectors[di];
                to.hits = d.hits;
                to.fiber_accepted = d.fiber_accepted;
                to.fiber_front = d.fiber_front;
                to.fiber_eligible = d.fiber_eligible;
                for (int pixel : d.touched) to.add(pixel, d.grid[pixel]);
                to.finish();
                result.metrics.add_recorded(to.power);
            }
        } else {
            for (size_t i = 0; i < use_threads; i++) {
                auto& from = pieces[i];
                auto& m = result.metrics;
                m.launched += from.metrics.launched;
                m.steps += from.metrics.steps;
                m.detector_hits += from.metrics.detector_hits;
                m.add_absorbed(from.metrics.absorbed);
                m.add_escaped(from.metrics.escaped);
                m.add_truncated(from.metrics.truncated);
                m.add_unresolved(from.metrics.unresolved);
                m.unresolved_rays += from.metrics.unresolved_rays;
                result.unresolved.insert(result.unresolved.end(), from.unresolved.begin(), from.unresolved.end());
                if (beam_enabled) result.beam.merge(from.beam);
                result.grin_segments.insert(result.grin_segments.end(), from.grin_segments.begin(), from.grin_segments.end());
                result.optical_paths.insert(result.optical_paths.end(), from.optical_paths.begin(), from.optical_paths.end());
                for (auto& path : from.paths) result.paths.push_back(std::move(path));
                for (size_t di = 0; di < scene.detectors.size(); di++) {
                    auto& to = scene.detectors[di];
                    auto& d = worker_scenes[i].detectors[di];
                    to.hits += d.hits;
                    to.fiber_accepted += d.fiber_accepted;
                    to.fiber_front += d.fiber_front;
                    to.fiber_eligible += d.fiber_eligible;
                    for (int pixel : d.touched) to.add(pixel, d.grid[pixel]);
                }
            }
            for (const auto& source : scene.sources) result.metrics.add_input(source.power);
            for (auto& detector : scene.detectors) {
                detector.finish();
                result.metrics.add_recorded(detector.power);
            }
        }

        auto& m = result.metrics;
        const double residual = m.residual();
        if (!std::isfinite(residual) || (m.input > 0.0 && std::abs(residual) / m.input > 1e-8)) {
            throw std::runtime_error("Compiled trace failed aggregate power conservation");
        }
        if (result.unresolved.size() > 1) {
            std::sort(result.unresolved.begin(), result.unresolved.end(), [](const auto& a, const auto& b) {
                return std::tie(a.source, a.ray) < std::tie(b.source, b.ray);
            });
        }
        if (result.unresolved.size() > optical::UNRESOLVED_EVENT_LIMIT)
            result.unresolved.resize(optical::UNRESOLVED_EVENT_LIMIT);
        if (result.grin_segments.size() > 1) {
            std::sort(result.grin_segments.begin(), result.grin_segments.end(), [](const auto& a, const auto& b) {
                return std::tie(a.source, a.ray, a.bounce) < std::tie(b.source, b.ray, b.bounce);
            });
        }
        if (result.optical_paths.size() > 1) {
            std::sort(result.optical_paths.begin(), result.optical_paths.end(), [](const auto& a, const auto& b) {
                return std::tie(a.source, a.ray) < std::tie(b.source, b.ray);
            });
        }
        if (result.paths.size() > 1) {
            std::sort(result.paths.begin(), result.paths.end(), [](const auto& a, const auto& b) {
                return std::make_pair(a.source, a.ray) < std::make_pair(b.source, b.ray);
            });
        }
        out_merge_ms = elapsed_ms(merge_started);
        result.trace_ms = elapsed_ms(started);
        ++generation;
    }

public:
    FastNscEngine(const char* json_str, size_t length, size_t threads)
        : scene(optical::read_scene(optical::Json::parse(json_str, json_str + length))),
          pool(threads),
          active_threads(threads) {
        validate_scene(scene);
        for (auto& source : scene.sources) source.initial = optical::Json();
        scene.freeze_coatings();
        fast.prepare(scene);
        prepared = std::make_unique<optical::PreparedPhysics>(scene);
        pieces.resize(threads);
        worker_scenes.reserve(threads);
        for (size_t i = 0; i < threads; i++) worker_scenes.push_back(scene);
    }

    raman::RamanOutput trace_raman_native(const std::string& settings) {
        cancelled.store(false, std::memory_order_relaxed);
        return raman::simulate_native(scene, fast, *prepared, worker_scenes, pool, cancelled,
                                      Json::parse(settings), &raman_scratch, generation);
    }

    void cancel() { cancelled.store(true, std::memory_order_relaxed); }

    void reload(const char* json_str, size_t length) {
        ++generation;
        raman_scratch.clear_scene_caches();
        optical::Scene next = optical::read_scene(optical::Json::parse(json_str, json_str + length));
        validate_scene(next);
        for (auto& source : next.sources) source.initial = optical::Json();
        next.freeze_coatings();
        // PreparedPhysics stores a reference to its scene. Bind it after the move.
        FastSceneData next_fast;
        next_fast.prepare(next);
        scene = std::move(next);
        fast = std::move(next_fast);
        prepared = std::make_unique<optical::PreparedPhysics>(scene);
        worker_scenes.clear();
        worker_scenes.reserve(active_threads);
        for (size_t i = 0; i < active_threads; i++) worker_scenes.push_back(scene);
    }

    void update_placements(const char* json_str, size_t length) {
        const Json patch = Json::parse(json_str, json_str + length);
        if (patch.at("kind") != "translation-v1") throw std::runtime_error("Unsupported placement update");
        auto origins = [&](const char* key, const auto& entries, auto identity) {
            const auto& rows = patch.at(key);
            if (rows.size() != entries.size()) throw std::runtime_error("Placement topology changed");
            std::vector<optical::Vec3> points;
            points.reserve(rows.size());
            for (size_t i = 0; i < rows.size(); i++) {
                if (rows[i].at("id").get<int>() != identity(entries[i]))
                    throw std::runtime_error("Placement object identity changed");
                auto p = optical::read_vec(rows[i].at("origin"));
                if (!std::isfinite(p.x) || !std::isfinite(p.y) || !std::isfinite(p.z))
                    throw std::runtime_error("Invalid placement coordinate");
                points.push_back(p);
            }
            return points;
        };
        const auto primitives = origins("primitives", scene.primitives, [](const auto& p) { return p.id; });
        const auto solids = origins("solids", scene.solids, [](const auto& p) { return p.id; });
        const auto sources = origins("sources", scene.sources, [](const auto& p) { return p.object; });
        const auto detectors = origins("detectors", scene.detectors, [](const auto& p) { return p.object; });
        std::array<std::vector<double>, 3> planes;
        const int axis = patch.at("beam").at("axis");
        if (axis != scene.beam_axis) throw std::runtime_error("Placement update changed beam axis");
        for (int a = 0; a < 3; a++) {
            planes[a] = patch.at("beam").at("planes").at(a).get<std::vector<double>>();
            if (planes[a].size() != scene.beam_planes[a].size())
                throw std::runtime_error("Placement update changed beam sampling");
            for (size_t i = 0; i < planes[a].size(); i++) {
                if (!std::isfinite(planes[a][i]) || (i && planes[a][i] <= planes[a][i - 1]))
                    throw std::runtime_error("Invalid placement beam planes");
            }
        }
        // Fast path: if only detectors moved (all primitives, solids, sources unchanged),
        // skip prepare_scene, BVH spatial.prepare, and fast.prepare!
        bool geometry_changed = false;
        for (size_t i = 0; i < primitives.size() && !geometry_changed; i++)
            if (!vec_equal(scene.primitives[i].origin, primitives[i])) geometry_changed = true;
        for (size_t i = 0; i < solids.size() && !geometry_changed; i++)
            if (!vec_equal(scene.solids[i].origin, solids[i])) geometry_changed = true;
        for (size_t i = 0; i < sources.size() && !geometry_changed; i++)
            if (!vec_equal(scene.sources[i].origin, sources[i])) geometry_changed = true;

        if (!geometry_changed) {
            for (size_t i = 0; i < detectors.size(); i++) scene.detectors[i].primitive.origin = detectors[i];
            scene.beam_planes = planes;
            for (auto& ws : worker_scenes) {
                for (size_t i = 0; i < detectors.size(); i++) ws.detectors[i].primitive.origin = detectors[i];
                ws.beam_planes = planes;
            }
            return;
        }
        ++generation;
        raman_scratch.clear_scene_caches();

        auto apply = [&](optical::Scene& s) {
            for (size_t i = 0; i < primitives.size(); i++) s.primitives[i].origin = primitives[i];
            for (size_t i = 0; i < solids.size(); i++) s.solids[i].origin = solids[i];
            for (size_t i = 0; i < sources.size(); i++) s.sources[i].origin = sources[i];
            for (size_t i = 0; i < detectors.size(); i++) s.detectors[i].primitive.origin = detectors[i];
            s.beam_planes = planes;
            optical::prepare_scene(s.primitives, s.solids);
            optical::validate_grins(s);
            s.spatial.prepare(s.primitives, s.solids);
        };
        if (scene.grins.empty()) {
            apply(scene);
        } else {
            auto validated = scene;
            apply(validated);
            scene = std::move(validated);
        }
        fast.prepare(scene);
        // Copy origins + prepared spatial index to worker scenes without pool sync overhead for small scenes.
        if (scene.primitives.size() <= 64) {
            for (auto& ws : worker_scenes) apply(ws);
        } else {
            pool.run(worker_scenes.size(), [&](size_t i) { apply(worker_scenes[i]); });
        }
    }

    void update_sources(const char* json_str, size_t length) {
        const Json patch = Json::parse(json_str, json_str + length);
        const auto& rows = patch.at("sources");
        if (rows.size() != scene.sources.size()) throw std::runtime_error("Source update changed the active source set");
        uint64_t total = 0;
        for (size_t i = 0; i < rows.size(); i++) {
            if (rows[i].at("object").get<int>() != scene.sources[i].object)
                throw std::runtime_error("Source update changed source identity");
            const int count = rows[i].at("count");
            if (count < 1) throw std::runtime_error("Invalid prepared source");
            total += uint64_t(count);
        }
        if (!total || total > (UINT64_C(1) << 30))
            throw std::runtime_error("A trace must launch between 1 and 1,073,741,824 rays, including all sources and the multiplier");
        auto apply = [&](optical::Scene& s) {
            for (size_t i = 0; i < rows.size(); i++) {
                s.sources[i].count = rows[i].at("count");
                s.sources[i].seed = rows[i].at("seed").get<uint64_t>();
            }
        };
        apply(scene);
        for (auto& ws : worker_scenes) apply(ws);
        fast.prepare(scene);
    }

    SummaryOutput trace_summary(bool beam_enabled) {
        SummaryOutput out;
        run_trace_core(beam_enabled, out.physical_ms, out.beam_ms, out.merge_ms);
        out.metrics = result.metrics;
        out.unresolved = result.unresolved;
        out.elapsed_ms = result.trace_ms;
        out.steps = result.metrics.steps;
        out.detectors.reserve(scene.detectors.size());
        for (const auto& d : scene.detectors) {
            DetectorSummaryOut ds;
            ds.object = d.object;
            ds.name = d.name;
            ds.hits = d.hits;
            ds.power = d.power;
            ds.nx = d.nx;
            ds.ny = d.ny;
            ds.width = d.width;
            ds.height = d.height;
            const double area = (d.width / d.nx) * (d.height / d.ny);
            double weight = 0.0, cx = 0.0, cy = 0.0, peak = 0.0;
            // Compute centroid, RMS, and peak directly from d.touched (no 2 MB grid copy!)
            for (int pixel : d.touched) {
                const int ix = pixel % d.nx;
                const int iy = pixel / d.nx;
                const double x_mid = 0.5 * (d.xedges[ix] + d.xedges[ix + 1]);
                const double y_mid = 0.5 * (d.yedges[iy] + d.yedges[iy + 1]);
                const double w = d.grid[pixel] / area;
                peak = std::max(peak, w);
                weight += w;
                cx += w * x_mid;
                cy += w * y_mid;
            }
            ds.peak_irradiance = peak;
            if (weight > 0.0) {
                cx /= weight;
                cy /= weight;
                double variance = 0.0;
                for (int pixel : d.touched) {
                    const int ix = pixel % d.nx;
                    const int iy = pixel / d.nx;
                    const double x_mid = 0.5 * (d.xedges[ix] + d.xedges[ix + 1]);
                    const double y_mid = 0.5 * (d.yedges[iy] + d.yedges[iy + 1]);
                    const double w = d.grid[pixel] / area;
                    const double dx = x_mid - cx, dy = y_mid - cy;
                    variance += w * (dx * dx + dy * dy);
                }
                ds.has_centroid = true;
                ds.cx = cx;
                ds.cy = cy;
                ds.has_rms = true;
                ds.rms_radius = std::sqrt(variance / weight);
            }
            if (d.fiber_na >= 0.0) {
                ds.has_fiber = true;
                ds.fiber_accepted = d.fiber_accepted;
                ds.fiber_front = d.fiber_front;
                ds.fiber_eligible = d.fiber_eligible;
                ds.fiber_not_accepted = d.power - d.fiber_accepted;
            }
            out.detectors.push_back(std::move(ds));
        }
        return out;
    }

    LiveOutput trace_live(bool want_detector, int max_path_rays, int max_grid_size) {
        LiveOutput out;
        double beam_ms = 0.0;
        run_trace_core(false, out.physical_ms, beam_ms, out.merge_ms);
        out.metrics = result.metrics;
        out.unresolved = result.unresolved;
        out.elapsed_ms = result.trace_ms;
        out.steps = result.metrics.steps;

        // Pack a strided sample of recorded display ray paths into flat Float32/Uint32 buffers.
        const int cap = std::max(0, max_path_rays);
        const size_t total_paths = result.paths.size();
        const size_t take = (cap > 0 && total_paths > 0) ? std::min(total_paths, size_t(cap)) : 0;
        out.ray_count = uint32_t(take);
        out.ray_offsets.reserve(take + 1);
        out.ray_wavelengths.reserve(take);
        out.ray_coords.reserve(take * 12);
        out.ray_offsets.push_back(0);
        for (size_t i = 0; i < take; ++i) {
            const size_t idx = (take == total_paths) ? i : (i * total_paths) / take;
            const auto& p = result.paths[idx];
            out.ray_wavelengths.push_back(float(p.wavelength));
            for (const auto& pt : p.points) {
                out.ray_coords.push_back(float(pt.x));
                out.ray_coords.push_back(float(pt.y));
                out.ray_coords.push_back(float(pt.z));
            }
            out.ray_offsets.push_back(uint32_t(out.ray_coords.size() / 3));
        }

        // Pack detector summaries + flat Float32 irradiance grids (downsampled via power-preserving box-sum if needed).
        const int gcap = std::max(1, max_grid_size);
        out.detectors.reserve(scene.detectors.size());
        for (const auto& d : scene.detectors) {
            LiveDetectorOut ds;
            ds.object = d.object;
            ds.name = d.name;
            ds.hits = d.hits;
            ds.power = d.power;
            ds.native_nx = d.nx;
            ds.native_ny = d.ny;
            ds.nx = d.nx;
            ds.ny = d.ny;
            ds.width = d.width;
            ds.height = d.height;
            const double area = (d.width / d.nx) * (d.height / d.ny);
            double weight = 0.0, cx = 0.0, cy = 0.0, peak = 0.0;
            for (int pixel : d.touched) {
                const int ix = pixel % d.nx;
                const int iy = pixel / d.nx;
                const double x_mid = 0.5 * (d.xedges[ix] + d.xedges[ix + 1]);
                const double y_mid = 0.5 * (d.yedges[iy] + d.yedges[iy + 1]);
                const double w = d.grid[pixel] / area;
                peak = std::max(peak, w);
                weight += w;
                cx += w * x_mid;
                cy += w * y_mid;
            }
            ds.peak_irradiance = peak;
            if (weight > 0.0) {
                cx /= weight;
                cy /= weight;
                double variance = 0.0;
                for (int pixel : d.touched) {
                    const int ix = pixel % d.nx;
                    const int iy = pixel / d.nx;
                    const double x_mid = 0.5 * (d.xedges[ix] + d.xedges[ix + 1]);
                    const double y_mid = 0.5 * (d.yedges[iy] + d.yedges[iy + 1]);
                    const double w = d.grid[pixel] / area;
                    const double dx = x_mid - cx, dy = y_mid - cy;
                    variance += w * (dx * dx + dy * dy);
                }
                ds.has_centroid = true;
                ds.cx = cx;
                ds.cy = cy;
                ds.has_rms = true;
                ds.rms_radius = std::sqrt(variance / weight);
            }
            if (d.fiber_na >= 0.0) {
                ds.has_fiber = true;
                ds.fiber_accepted = d.fiber_accepted;
                ds.fiber_front = d.fiber_front;
                ds.fiber_eligible = d.fiber_eligible;
                ds.fiber_not_accepted = d.power - d.fiber_accepted;
            }
            if (want_detector) {
                int gx = d.nx, gy = d.ny;
                if (d.nx > gcap || d.ny > gcap) {
                    if (d.nx >= d.ny) {
                        gx = gcap;
                        gy = std::max(1, int(std::lround(double(d.ny) * double(gcap) / double(d.nx))));
                    } else {
                        gy = gcap;
                        gx = std::max(1, int(std::lround(double(d.nx) * double(gcap) / double(d.ny))));
                    }
                }
                ds.nx = gx;
                ds.ny = gy;
                ds.has_grid = true;
                const double cell_area = (d.width / double(gx)) * (d.height / double(gy));
                const double inv_cell_area = 1.0 / cell_area;
                const size_t total_cells = size_t(gx) * size_t(gy);
                if (gx == d.nx && gy == d.ny) {
                    ds.grid.assign(total_cells, 0.0f);
                    for (int pixel : d.touched) {
                        ds.grid[size_t(pixel)] = float(d.grid[size_t(pixel)] * inv_cell_area);
                    }
                } else {
                    std::vector<double> accum(total_cells, 0.0);
                    for (int pixel : d.touched) {
                        const int ix = pixel % d.nx;
                        const int iy = pixel / d.nx;
                        const int ox = std::min(gx - 1, int((int64_t(ix) * gx) / d.nx));
                        const int oy = std::min(gy - 1, int((int64_t(iy) * gy) / d.ny));
                        accum[size_t(oy) * size_t(gx) + size_t(ox)] += d.grid[size_t(pixel)];
                    }
                    ds.grid.resize(total_cells);
                    for (size_t idx = 0; idx < total_cells; ++idx) {
                        ds.grid[idx] = float(accum[idx] * inv_cell_area);
                    }
                }
            }
            out.detectors.push_back(std::move(ds));
        }
        return out;
    }

    FullOutput trace_full(bool beam_enabled) {
        double physical_ms = 0.0, beam_ms = 0.0, merge_ms = 0.0;
        run_trace_core(beam_enabled, physical_ms, beam_ms, merge_ms);
        const auto pack_started = Clock::now();
        FullOutput out;
        out.physical_ms = physical_ms;
        auto add_buffer = [&](std::string name, size_t stride, std::vector<double> values) -> size_t {
            out.buffers.push_back({std::move(name), stride, std::move(values)});
            return out.buffers.size() - 1;
        };
        auto& m = result.metrics;
        Json meta = {
            {"schema", "optical-compiled-frame-v1"},
            {"generation", generation},
            {"threads", active_threads},
            {"threadCapacity", worker_scenes.size()},
            {"claimChunk", 128},
            {"elapsedMs", result.trace_ms},
            {"metrics", {
                {"launched", m.launched},
                {"inputPower", m.input},
                {"recordedPower", m.recorded},
                {"absorbedPower", m.absorbed},
                {"escapedPower", m.escaped},
                {"truncatedPower", m.truncated},
                {"unresolvedPower", m.unresolved},
                {"unresolvedRays", m.unresolved_rays},
                {"energyResidual", m.residual()},
            }},
            {"phaseMs", {{"physical", physical_ms}, {"beam", beam_ms}, {"merge", merge_ms}}},
            {"steps", m.steps},
            {"beamCrossingOperations", result.beam.crossing_operations},
            {"sources", Json::array()},
            {"detectors", Json::array()},
        };
        for (const auto& source : scene.sources) {
            meta["sources"].push_back({{"object", source.object}, {"name", source.name}, {"rays", source.count}, {"power", source.power}});
        }
        meta["unresolved"] = Json::array();
        for (const auto& u : result.unresolved) {
            meta["unresolved"].push_back({{"source", u.source}, {"rayId", u.ray}, {"bounce", u.bounce}, {"position", optical::write_vec(u.position)}, {"reason", u.reason}});
        }
        if (!scene.grins.empty()) {
            std::vector<double> segments, paths;
            segments.reserve(result.grin_segments.size() * 8);
            paths.reserve(result.optical_paths.size() * 3);
            for (const auto& g : result.grin_segments) {
                segments.insert(segments.end(), {double(g.source), double(g.ray), double(g.bounce), double(g.object), g.arc, g.opl, g.momentum_error, g.transport_error});
            }
            for (const auto& p : result.optical_paths) {
                paths.insert(paths.end(), {double(p.source), double(p.ray), p.opl});
            }
            const size_t seg_count = segments.size() / 8, path_count = paths.size() / 3;
            meta["grin"] = {
                {"segments", descriptor(add_buffer("grinSegments", 8, std::move(segments)), seg_count, 8)},
                {"opticalPaths", descriptor(add_buffer("grinOpticalPaths", 3, std::move(paths)), path_count, 3)},
            };
        }
        std::vector<double> vertices, path_index;
        for (const auto& p : result.paths) {
            path_index.insert(path_index.end(), {double(p.source), double(p.ray), p.wavelength, double(vertices.size() / 3), double(p.points.size())});
            for (const auto& pt : p.points) vertices.insert(vertices.end(), {pt.x, pt.y, pt.z});
        }
        const size_t vertex_count = vertices.size() / 3, path_count = path_index.size() / 5;
        meta["paths"] = {
            {"index", descriptor(add_buffer("pathIndex", 5, std::move(path_index)), path_count, 5)},
            {"points", descriptor(add_buffer("pathPoints", 3, std::move(vertices)), vertex_count, 3)},
        };
        for (const auto& d : scene.detectors) {
            const double area = (d.width / d.nx) * (d.height / d.ny);
            double weight = 0.0, cx = 0.0, cy = 0.0, peak = 0.0;
            std::vector<double> values(d.grid.size(), 0.0), xs(d.nx), ys(d.ny), pixels;
            pixels.reserve(d.touched.size());
            for (int x = 0; x < d.nx; x++) xs[x] = 0.5 * (d.xedges[x] + d.xedges[x + 1]);
            for (int y = 0; y < d.ny; y++) ys[y] = 0.5 * (d.yedges[y] + d.yedges[y + 1]);
            for (int pixel : d.touched) {
                const double w = d.grid[pixel] / area;
                values[pixel] = w;
                pixels.push_back(pixel);
                peak = std::max(peak, w);
                weight += w;
                cx += w * xs[pixel % d.nx];
                cy += w * ys[pixel / d.nx];
            }
            Json centroid = {nullptr, nullptr}, rms = nullptr;
            if (weight > 0.0) {
                cx /= weight;
                cy /= weight;
                double variance = 0.0;
                for (int pixel : d.touched) {
                    const double dx = xs[pixel % d.nx] - cx, dy = ys[pixel / d.nx] - cy;
                    variance += values[pixel] * (dx * dx + dy * dy);
                }
                centroid = {cx, cy};
                rms = std::sqrt(variance / weight);
            }
            const size_t grid_id = add_buffer("detector:" + std::to_string(d.object), d.nx, std::move(values));
            const size_t pixels_count = pixels.size();
            const size_t pixels_id = add_buffer("detectorPixels:" + std::to_string(d.object), 1, std::move(pixels));
            meta["detectors"].push_back({
                {"object", d.object}, {"name", d.name}, {"width", d.width}, {"height", d.height},
                {"nx", d.nx}, {"ny", d.ny}, {"power", d.power}, {"hits", d.hits},
                {"centroid", centroid}, {"rmsRadius", rms}, {"x", xs}, {"y", ys},
                {"grid", descriptor(grid_id, d.ny, d.nx)},
                {"positivePixels", descriptor(pixels_id, pixels_count, 1)},
                {"peakIrradiance", peak}, {"irradianceUnit", "W/mm²"},
            });
            if (d.fiber_na >= 0.0) {
                meta["detectors"].back()["fiber"] = {
                    {"acceptedPower", d.fiber_accepted},
                    {"frontPower", d.fiber_front},
                    {"eligibleHits", d.fiber_eligible},
                    {"notAcceptedPower", d.power - d.fiber_accepted},
                };
            }
        }
        auto& beam = result.beam;
        if (!beam.enabled) {
            meta["beam"] = nullptr;
        } else {
            Json b = {{"axis", beam.global_axis}, {"planes", beam.planes[beam.global_axis]}, {"histories", Json::array()}, {"familyPlanes", beam.planes}};
            for (const auto& history : beam.histories) {
                Json names = Json::array();
                for (int step : history) names.push_back(scene.surfaces[step / 2].name + (step % 2 ? " R" : " T"));
                b["histories"].push_back(names);
            }
            std::vector<double> global, finite, legs, faces;
            for (const auto& [source, s] : beam.sources) {
                for (int which = 0; which < 2; which++) {
                    for (int sign = 0; sign < 2; sign++) {
                        const auto& rows = (which ? s.finite : s.global).signs[sign];
                        for (size_t j = 0; j < rows.size(); j++) {
                            if (rows[j].count) {
                                auto& to = which ? finite : global;
                                to.insert(to.end(), {double(source), -1.0, double(beam.global_axis), sign ? 1.0 : -1.0, beam.planes[beam.global_axis][j]});
                                push_moment(to, rows[j], 2);
                            }
                        }
                    }
                }
                for (size_t leg = 0; leg < s.legs.size(); leg++) {
                    if (!s.legs[leg] || !s.legs[leg]->finite_seen) continue;
                    const auto& l = *s.legs[leg];
                    const int axis = optical::BeamCollector::dominant(l.orientation);
                    for (int sign = 0; sign < 2; sign++) {
                        for (size_t j = 0; j < l.axis[axis].signs[sign].size(); j++) {
                            const auto& row = l.axis[axis].signs[sign][j];
                            if (!row.count) continue;
                            legs.insert(legs.end(), {double(source), double(leg), double(axis), sign ? 1.0 : -1.0, beam.planes[axis][j]});
                            push_moment(legs, row, 2);
                        }
                    }
                }
                for (const auto& [key, face] : s.faces) {
                    const int parent = key[0], leg = key[1], side = key[2], axis = key[3];
                    const int target = side ? leg : parent;
                    if (size_t(target) >= s.legs.size() || !s.legs[target] || !s.legs[target]->finite_seen ||
                        axis != optical::BeamCollector::dominant(s.legs[target]->orientation)) continue;
                    faces.insert(faces.end(), {double(source), double(parent), double(leg), double(side), double(axis), double(key[4]), double(face.primitive)});
                    push_moment(faces, face.moments, 3);
                    faces.insert(faces.end(), {face.low.x, face.low.y, face.low.z, face.high.x, face.high.y, face.high.z});
                }
            }
            for (auto pair : {std::make_pair("rows", &global), std::make_pair("pathRows", &finite), std::make_pair("legRows", &legs)}) {
                const size_t count = pair.second->size() / 13;
                b[pair.first] = descriptor(add_buffer(pair.first, 13, std::move(*pair.second)), count, 13);
            }
            const size_t face_count = faces.size() / 25;
            b["faces"] = descriptor(add_buffer("faces", 25, std::move(faces)), face_count, 25);
            b["surfaceNames"] = Json::array();
            for (const auto& surface : scene.surfaces) b["surfaceNames"].push_back(surface.name);
            meta["beam"] = std::move(b);
        }
        meta["buffers"] = Json::array();
        for (size_t i = 0; i < out.buffers.size(); i++) {
            meta["buffers"].push_back({{"id", i}, {"name", out.buffers[i].name}, {"length", out.buffers[i].values.size()}, {"stride", out.buffers[i].stride}});
        }
        meta["packingMs"] = elapsed_ms(pack_started);
        out.metadata = meta.dump();
        return out;
    }
};

} // namespace optical_fast
