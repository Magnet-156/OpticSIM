#include "trace.hpp"
#include <atomic>
#include <condition_variable>
#include <mutex>
#include <thread>
#include <unordered_map>

#ifdef __EMSCRIPTEN__
#include <emscripten/emscripten.h>
#define OW_EXPORT EMSCRIPTEN_KEEPALIVE
EM_JS(void, ow_progress, (int phase, int completed, int total), {
 try { if (Module.owTraceProgress) Module.owTraceProgress(phase, completed, total); } catch (_) { /* Reporting must not interrupt active native workers. */ }
});
#else
#define OW_EXPORT
inline void ow_progress(int,int,int) {}
#endif

namespace {
using optical::Json;
using Clock=std::chrono::steady_clock;
double milliseconds(Clock::time_point start){return std::chrono::duration<double,std::milli>(Clock::now()-start).count();}

// The browser instantiates this module inside its dedicated optical worker.
// These condition-variable waits must never run on the browser UI thread.
class Pool {
 std::mutex mutex;
 std::condition_variable wake,done;
 std::vector<std::thread> workers;
 std::function<void(size_t)> task;
 std::vector<std::exception_ptr> errors;
 size_t epoch=0,remaining=0,active=0;
 bool stop=false;
public:
 explicit Pool(size_t count):errors(count){
  try {for(size_t index=0;index<count;index++)workers.emplace_back([this,index]{
   size_t seen=0;
   for(;;){
    std::unique_lock<std::mutex> lock(mutex);wake.wait(lock,[&]{return stop||(epoch!=seen&&index<active);});if(stop)return;
    seen=epoch;lock.unlock();
    try{task(index);}catch(...){errors[index]=std::current_exception();}
    lock.lock();if(!--remaining)done.notify_one();
   }
  });}catch(...){shutdown();throw;}
 }
 ~Pool(){shutdown();}
 void shutdown(){ {std::lock_guard<std::mutex> lock(mutex);stop=true;}wake.notify_all();for(auto& worker:workers)if(worker.joinable())worker.join(); }
 void run(size_t count,std::function<void(size_t)> next,std::function<void()> progress={}){
  if(count<1||count>workers.size())throw std::runtime_error("Invalid active worker count");
  {std::lock_guard<std::mutex> lock(mutex);task=std::move(next);std::fill(errors.begin(),errors.end(),nullptr);active=count;remaining=count;++epoch;}
  wake.notify_all();std::unique_lock<std::mutex> lock(mutex);
  if(progress){while(!done.wait_for(lock,std::chrono::milliseconds(100),[&]{return remaining==0;})){lock.unlock();progress();lock.lock();}}
  else done.wait(lock,[&]{return remaining==0;});
  lock.unlock();
  for(auto& error:errors)if(error)std::rethrow_exception(error);
 }
};

// Numeric output is column-described packed Float64, including integer fields
// whose present contract is bounded below 2^53. No physical value is cast to f32.
struct Buffer {std::string name;size_t stride=1;std::vector<double> values;};
struct Engine {
 optical::Scene scene;
 optical::InitialStates initial_states;
 std::vector<optical::Scene> worker_scenes;
 Pool pool;
 std::vector<optical::Result> pieces;
 optical::Result result;
 std::vector<Buffer> buffers;
 std::string metadata,error;
 uint64_t generation=0;
 size_t active_threads=0;int claim_chunk=128;
 bool result_valid=false;
 double physical_ms=0,beam_ms=0,merge_ms=0;
 explicit Engine(optical::Scene prepared,size_t threads):scene(std::move(prepared)),initial_states(optical::prepare_initial_states(scene)),pool(threads),pieces(threads),active_threads(threads){
  // Shorter GRIN claims balance variable curved paths across browser workers.
  if(!scene.grins.empty())claim_chunk=64;
  // Exported reference initial rays are test fixtures, never needed at runtime.
  for(auto& source:scene.sources)source.initial=Json();
  scene.freeze_coatings();
  worker_scenes.reserve(threads);for(size_t i=0;i<threads;i++)worker_scenes.push_back(scene);
 }
 void set_active_threads(size_t count){if(count<1||count>worker_scenes.size())throw std::runtime_error("Active thread count exceeds the prepared worker capacity");active_threads=count;error.clear();}
 void set_claim_chunk(int count){if(count<1||count>1024)throw std::runtime_error("Ray claim chunk must be between one and 1024");claim_chunk=count;error.clear();}
 void update_placements(const Json& patch){
  result_valid=false;
  if(patch.at("kind")!="translation-v1")throw std::runtime_error("Unsupported placement update");
  auto origins=[&](const char* key,const auto& entries,auto identity){
   const auto& rows=patch.at(key);if(rows.size()!=entries.size())throw std::runtime_error("Placement topology changed");
   std::vector<optical::Vec3> points;points.reserve(rows.size());
   for(size_t i=0;i<rows.size();i++){
    if(rows[i].at("id").get<int>()!=identity(entries[i]))throw std::runtime_error("Placement object identity changed");
    auto p=optical::read_vec(rows[i].at("origin"));if(!std::isfinite(p.x)||!std::isfinite(p.y)||!std::isfinite(p.z))throw std::runtime_error("Invalid placement coordinate");points.push_back(p);
   }return points;
  };
  const auto primitives=origins("primitives",scene.primitives,[](const auto& p){return p.id;});
  const auto solids=origins("solids",scene.solids,[](const auto& p){return p.id;});
  const auto sources=origins("sources",scene.sources,[](const auto& p){return p.object;});
  const auto detectors=origins("detectors",scene.detectors,[](const auto& p){return p.object;});
  std::array<std::vector<double>,3> planes;
  const int axis=patch.at("beam").at("axis");if(axis!=scene.beam_axis)throw std::runtime_error("Placement update changed beam axis");
  for(int a=0;a<3;a++){
   planes[a]=patch.at("beam").at("planes").at(a).get<std::vector<double>>();
   if(planes[a].size()!=scene.beam_planes[a].size())throw std::runtime_error("Placement update changed beam sampling");
   for(size_t i=0;i<planes[a].size();i++)if(!std::isfinite(planes[a][i])||(i&&planes[a][i]<=planes[a][i-1]))throw std::runtime_error("Invalid placement beam planes");
  }
  auto changed=[](optical::Vec3 a,optical::Vec3 b){return a.x!=b.x||a.y!=b.y||a.z!=b.z;};
  std::vector<bool> moved_sources;for(size_t i=0;i<sources.size();i++)moved_sources.push_back(changed(sources[i],scene.sources[i].origin));
  bool moved_solids=false;for(size_t i=0;i<solids.size();i++)moved_solids|=changed(solids[i],scene.solids[i].origin);
  auto apply=[&](optical::Scene& s){
   for(size_t i=0;i<primitives.size();i++)s.primitives[i].origin=primitives[i];
   for(size_t i=0;i<solids.size();i++)s.solids[i].origin=solids[i];
   for(size_t i=0;i<sources.size();i++)s.sources[i].origin=sources[i];
   for(size_t i=0;i<detectors.size();i++)s.detectors[i].primitive.origin=detectors[i];
   s.beam_planes=planes;optical::prepare_scene(s.primitives,s.solids);optical::validate_grins(s);s.spatial.prepare(s.primitives,s.solids);
  };
  if(scene.grins.empty())apply(scene);
  else {auto validated=scene;apply(validated);scene=std::move(validated);}

  // Every worker must see the changed bounds, including currently inactive workers.
  pool.run(worker_scenes.size(),[&](size_t i){apply(worker_scenes[i]);});
  if(!initial_states.empty()){
   std::atomic<int> next(0);int total=0;for(auto& source:scene.sources)total+=source.count;
   pool.run(active_threads,[&](size_t){for(;;){int first=next.fetch_add(128);if(first>=total)break;for(int global=first;global<std::min(first+128,total);global++){
    size_t si=0;int id=global;while(id>=scene.sources[si].count){id-=scene.sources[si].count;si++;}
    auto& state=initial_states[si][id];
    if(moved_sources[si])state=optical::generate_source(scene,scene.sources[si],uint32_t(id));
    else if(moved_solids){auto material=scene.material_at(optical::owner(scene.solids,state.position),state.wavelength,state.position);state.n=material.n;state.k=material.k;}
   }}});
  }
  metadata.clear();error.clear();
 }
 // Re-seed or re-count the prepared sources (same sources, same order) without
 // rebuilding the scene. Source births are regenerated exactly as on creation.
 void update_sources(const Json& patch){
  result_valid=false;
  const auto& rows=patch.at("sources");
  if(rows.size()!=scene.sources.size())throw std::runtime_error("Source update changed the active source set");
  uint64_t total=0;
  for(size_t i=0;i<rows.size();i++){
   if(rows[i].at("object").get<int>()!=scene.sources[i].object)throw std::runtime_error("Source update changed source identity");
   const int count=rows[i].at("count");if(count<1)throw std::runtime_error("Invalid prepared source");total+=uint64_t(count);
  }
  if(!total||total>(UINT64_C(1)<<30))throw std::runtime_error("A trace must launch between 1 and 1,073,741,824 rays, including all sources and the multiplier");
  auto apply=[&](optical::Scene& s){for(size_t i=0;i<rows.size();i++){s.sources[i].count=rows[i].at("count");s.sources[i].seed=rows[i].at("seed").get<uint64_t>();}};
  apply(scene);for(auto& worker:worker_scenes)apply(worker);
  initial_states=optical::prepare_initial_states(scene);
  metadata.clear();error.clear();
 }
 size_t add_buffer(std::string name,size_t stride,std::vector<double> values){buffers.push_back({std::move(name),stride,std::move(values)});return buffers.size()-1;}
 static Json descriptor(size_t index,size_t rows,size_t stride){return {{"buffer",index},{"rows",rows},{"stride",stride},{"type","Float64Array"}};}
 template<class Moment> static void moment(std::vector<double>& into,const Moment& m,int dimension){
  into.push_back(double(m.count));into.push_back(m.w);into.push_back(m.w*m.w/m.w2);
  for(int i=0;i<dimension;i++)into.push_back(m.mean[i]);
  for(int i=0;i<dimension;i++)for(int j=i;j<dimension;j++)into.push_back(m.cov(i,j)/m.w);
 }
 void pack(double compute_ms){
  const auto started=Clock::now();buffers.clear();auto& m=result.metrics;
  Json out={{"schema","optical-compiled-frame-v1"},{"generation",generation},{"threads",active_threads},{"threadCapacity",worker_scenes.size()},{"claimChunk",claim_chunk},{"elapsedMs",compute_ms},
   {"metrics",{{"launched",m.launched},{"inputPower",m.input},{"recordedPower",m.recorded},{"absorbedPower",m.absorbed},{"escapedPower",m.escaped},{"truncatedPower",m.truncated},{"unresolvedPower",m.unresolved},{"unresolvedRays",m.unresolved_rays},{"energyResidual",m.residual()}}},
   {"phaseMs",{{"physical",physical_ms},{"beam",beam_ms},{"merge",merge_ms}}},{"steps",m.steps},{"beamCrossingOperations",result.beam.crossing_operations},{"sources",Json::array()},{"detectors",Json::array()}};
  for(const auto& source:scene.sources)out["sources"].push_back({{"object",source.object},{"name",source.name},{"rays",source.count},{"power",source.power}});
  out["unresolved"]=Json::array();for(const auto& u:result.unresolved)out["unresolved"].push_back({{"source",u.source},{"rayId",u.ray},{"bounce",u.bounce},{"position",optical::write_vec(u.position)},{"reason",u.reason}});
  if(!scene.grins.empty()){
   std::vector<double> segments,paths;segments.reserve(result.grin_segments.size()*8);paths.reserve(result.optical_paths.size()*3);
   for(const auto& g:result.grin_segments)segments.insert(segments.end(),{double(g.source),double(g.ray),double(g.bounce),double(g.object),g.arc,g.opl,g.momentum_error,g.transport_error});
   for(const auto& p:result.optical_paths)paths.insert(paths.end(),{double(p.source),double(p.ray),p.opl});
   const size_t segment_count=segments.size()/8,path_count=paths.size()/3;
   out["grin"]={{"segments",descriptor(add_buffer("grinSegments",8,std::move(segments)),segment_count,8)},{"opticalPaths",descriptor(add_buffer("grinOpticalPaths",3,std::move(paths)),path_count,3)}};
  }
  std::vector<double> vertices,path_index;
  for(auto& p:result.paths){path_index.insert(path_index.end(),{double(p.source),double(p.ray),p.wavelength,double(vertices.size()/3),double(p.points.size())});for(auto point:p.points)vertices.insert(vertices.end(),{point.x,point.y,point.z});}
  auto vertex_count=vertices.size()/3,path_count=path_index.size()/5;
  out["paths"]={{"index",descriptor(add_buffer("pathIndex",5,std::move(path_index)),path_count,5)},{"points",descriptor(add_buffer("pathPoints",3,std::move(vertices)),vertex_count,3)}};
  for(auto& d:scene.detectors){
   double area=(d.width/d.nx)*(d.height/d.ny),weight=0,cx=0,cy=0,peak=0;
   std::vector<double> values(d.grid.size(),0),xs(d.nx),ys(d.ny),pixels;pixels.reserve(d.touched.size());
   for(int x=0;x<d.nx;x++)xs[x]=.5*(d.xedges[x]+d.xedges[x+1]);for(int y=0;y<d.ny;y++)ys[y]=.5*(d.yedges[y]+d.yedges[y+1]);
   // d.touched is sorted by finish(): identical row-major accumulation order,
   // omitting zero addends only. The full detector grid is still exported.
   for(int pixel:d.touched){double w=d.grid[pixel]/area;values[pixel]=w;pixels.push_back(pixel);peak=std::max(peak,w);weight+=w;cx+=w*xs[pixel%d.nx];cy+=w*ys[pixel/d.nx];}
   Json centroid={nullptr,nullptr},rms=nullptr;
   if(weight>0){cx/=weight;cy/=weight;double variance=0;for(int pixel:d.touched){double dx=xs[pixel%d.nx]-cx,dy=ys[pixel/d.nx]-cy;variance+=values[pixel]*(dx*dx+dy*dy);}centroid={cx,cy};rms=std::sqrt(variance/weight);}
   size_t grid_id=add_buffer("detector:"+std::to_string(d.object),d.nx,std::move(values));size_t pixels_count=pixels.size(),pixels_id=add_buffer("detectorPixels:"+std::to_string(d.object),1,std::move(pixels));
   out["detectors"].push_back({{"object",d.object},{"name",d.name},{"width",d.width},{"height",d.height},{"nx",d.nx},{"ny",d.ny},{"power",d.power},{"hits",d.hits},{"centroid",centroid},{"rmsRadius",rms},{"x",xs},{"y",ys},{"grid",descriptor(grid_id,d.ny,d.nx)},{"positivePixels",descriptor(pixels_id,pixels_count,1)},{"peakIrradiance",peak},{"irradianceUnit","W/mm²"}});
   if(d.fiber_na>=0)out["detectors"].back()["fiber"]={{"acceptedPower",d.fiber_accepted},{"frontPower",d.fiber_front},{"eligibleHits",d.fiber_eligible},{"notAcceptedPower",d.power-d.fiber_accepted}};
  }
  auto& beam=result.beam;
  if(!beam.enabled)out["beam"]=nullptr;
  else {
   Json b={{"axis",beam.global_axis},{"planes",beam.planes[beam.global_axis]},{"histories",Json::array()},{"familyPlanes",beam.planes}};
   for(auto& history:beam.histories){Json names=Json::array();for(int step:history)names.push_back(scene.surfaces[step/2].name+(step%2?" R":" T"));b["histories"].push_back(names);}
   std::vector<double> global,finite,legs,faces;
   for(auto& [source,s]:beam.sources){
    for(int which=0;which<2;which++)for(int sign=0;sign<2;sign++){
     const auto& rows=(which?s.finite:s.global).signs[sign];for(size_t j=0;j<rows.size();j++)if(rows[j].count){auto& to=which?finite:global;to.insert(to.end(),{double(source),-1.,double(beam.global_axis),sign?1.:-1.,beam.planes[beam.global_axis][j]});moment(to,rows[j],2);}
    }
    for(size_t leg=0;leg<s.legs.size();leg++)if(s.legs[leg]&&s.legs[leg]->finite_seen){const auto& l=*s.legs[leg];int axis=optical::BeamCollector::dominant(l.orientation);
     for(int sign=0;sign<2;sign++)for(size_t j=0;j<l.axis[axis].signs[sign].size();j++){const auto& row=l.axis[axis].signs[sign][j];if(!row.count)continue;legs.insert(legs.end(),{double(source),double(leg),double(axis),sign?1.:-1.,beam.planes[axis][j]});moment(legs,row,2);}
    }
    for(auto& [key,face]:s.faces){int parent=key[0],leg=key[1],side=key[2],axis=key[3],target=side?leg:parent;
     if(size_t(target)>=s.legs.size()||!s.legs[target]||!s.legs[target]->finite_seen||axis!=optical::BeamCollector::dominant(s.legs[target]->orientation))continue;
     faces.insert(faces.end(),{double(source),double(parent),double(leg),double(side),double(axis),double(key[4]),double(face.primitive)});moment(faces,face.moments,3);faces.insert(faces.end(),{face.low.x,face.low.y,face.low.z,face.high.x,face.high.y,face.high.z});
    }
   }
   // A planar row is 5 identifiers + count, power, effective count + 2 means + 3 covariance entries.
   for(auto pair:{std::make_pair("rows",&global),std::make_pair("pathRows",&finite),std::make_pair("legRows",&legs)}){size_t count=pair.second->size()/13;b[pair.first]=descriptor(add_buffer(pair.first,13,std::move(*pair.second)),count,13);}
   size_t face_count=faces.size()/25;b["faces"]=descriptor(add_buffer("faces",25,std::move(faces)),face_count,25);b["surfaceNames"]=Json::array();for(auto& surface:scene.surfaces)b["surfaceNames"].push_back(surface.name);
   out["beam"]=std::move(b);
  }
  out["buffers"]=Json::array();for(size_t i=0;i<buffers.size();i++)out["buffers"].push_back({{"id",i},{"name",buffers[i].name},{"length",buffers[i].values.size()},{"stride",buffers[i].stride}});
  out["packingMs"]=milliseconds(started);metadata=out.dump();
 }
 void trace(bool beam_enabled,bool report_progress=false){
  const auto started=Clock::now();result_valid=false;metadata.clear();error.clear();
  // Shrinking discards inactive result pieces; reactivation creates empty pieces.
  // Inactive detector grids stay allocated but are excluded from the merge and
  // are reset by optical::trace before their worker is used again.
  pieces.resize(active_threads);
  int rays=0;for(auto& s:scene.sources)rays+=s.count;std::atomic<int> next(0),completed(0);
  // Large populations accumulate every axis directly instead of retaining
  // every segment until finalization. Full-population leg selection is unchanged.
  const bool immediate_beam=rays>100000;
  result=optical::Result();buffers.clear();
  if(report_progress)ow_progress(0,0,rays);
  pool.run(active_threads,[&](size_t i){
   if(immediate_beam)pieces[i]=optical::Result();
   int previous=0;
   pieces[i]=optical::trace(worker_scenes[i],beam_enabled,false,[&](){
    // A claim is counted only AFTER all of its rays have completed transport.
    if(report_progress)completed.fetch_add(previous,std::memory_order_relaxed);
    int first=next.fetch_add(claim_chunk);previous=std::max(0,std::min(claim_chunk,rays-first));
    return optical::RayRange{first,first+previous};
   },true,initial_states.empty()?nullptr:&initial_states,scene.grins.empty()?nullptr:&pieces[i].beam.curve_pieces,immediate_beam);
  },report_progress?std::function<void()>([&]{ow_progress(0,completed.load(std::memory_order_relaxed),rays);}):std::function<void()>{});
  if(report_progress)ow_progress(1,rays,rays);
  physical_ms=milliseconds(started);const auto beam_started=Clock::now();
  #ifdef BEAM_DEFER_PLANES
  auto axes=optical::shared_beam_axes(pieces);pool.run(active_threads,[&](size_t i){if(pieces[i].beam.defer_planes)pieces[i].beam.complete_deferred(axes[i]);else pieces[i].beam.finalize();});
  #else
  for(auto& piece:pieces)piece.beam.finalize();
  #endif
  beam_ms=milliseconds(beam_started);const auto merge_started=Clock::now();
  result=optical::Result();result.beam=optical::BeamCollector(scene.beam_axis,scene.beam_planes);result.beam.enabled=beam_enabled;for(auto& detector:scene.detectors)detector.reset();
  for(size_t i=0;i<pieces.size();i++){auto& from=pieces[i];auto& m=result.metrics;m.launched+=from.metrics.launched;m.steps+=from.metrics.steps;m.detector_hits+=from.metrics.detector_hits;m.add_absorbed(from.metrics.absorbed);m.add_escaped(from.metrics.escaped);m.add_truncated(from.metrics.truncated);m.add_unresolved(from.metrics.unresolved);m.unresolved_rays+=from.metrics.unresolved_rays;result.unresolved.insert(result.unresolved.end(),from.unresolved.begin(),from.unresolved.end());result.beam.merge(from.beam);result.grin_segments.insert(result.grin_segments.end(),from.grin_segments.begin(),from.grin_segments.end());result.optical_paths.insert(result.optical_paths.end(),from.optical_paths.begin(),from.optical_paths.end());for(auto& path:from.paths)result.paths.push_back(std::move(path));
   for(size_t di=0;di<scene.detectors.size();di++){auto& to=scene.detectors[di];auto& d=worker_scenes[i].detectors[di];to.hits+=d.hits;to.fiber_accepted+=d.fiber_accepted;to.fiber_front+=d.fiber_front;to.fiber_eligible+=d.fiber_eligible;for(int pixel:d.touched)to.add(pixel,d.grid[pixel]);}
  }
  for(auto& source:scene.sources)result.metrics.add_input(source.power);for(auto& detector:scene.detectors){detector.finish();result.metrics.add_recorded(detector.power);}
  auto& m=result.metrics;double residual=m.residual();if(!std::isfinite(residual)||(m.input>0&&std::abs(residual)/m.input>1e-8))throw std::runtime_error("Compiled trace failed aggregate power conservation");
  // Thread-independent event order: by source and ray, then the first few.
  std::sort(result.unresolved.begin(),result.unresolved.end(),[](const auto& a,const auto& b){return std::tie(a.source,a.ray)<std::tie(b.source,b.ray);});
  if(result.unresolved.size()>optical::UNRESOLVED_EVENT_LIMIT)result.unresolved.resize(optical::UNRESOLVED_EVENT_LIMIT);
  std::sort(result.grin_segments.begin(),result.grin_segments.end(),[](const auto& a,const auto& b){return std::tie(a.source,a.ray,a.bounce)<std::tie(b.source,b.ray,b.bounce);});
  std::sort(result.optical_paths.begin(),result.optical_paths.end(),[](const auto& a,const auto& b){return std::tie(a.source,a.ray)<std::tie(b.source,b.ray);});
  std::sort(result.paths.begin(),result.paths.end(),[](auto& a,auto& b){return std::make_pair(a.source,a.ray)<std::make_pair(b.source,b.ray);});merge_ms=milliseconds(merge_started);result.trace_ms=milliseconds(started);++generation;pack(result.trace_ms);result_valid=true;
 }
};
std::unordered_map<uintptr_t,std::unique_ptr<Engine>> engines;
std::string last_error;
Engine& get(uintptr_t id){auto it=engines.find(id);if(it==engines.end())throw std::runtime_error("Invalid optical scene handle");return *it->second;}
void validate(const optical::Scene& scene){
 if(scene.audit.contains("issues")&&!scene.audit["issues"].empty())throw std::runtime_error("Prepared scene has unresolved audit issues");
 if(scene.max_depth<1||scene.max_depth>1000||scene.beam_axis<0||scene.beam_axis>2)throw std::runtime_error("Invalid prepared trace options");
 uint64_t total=0;for(auto& source:scene.sources){if(source.count<1||!std::isfinite(source.power)||!(source.power>0)||source.wavelengths.empty())throw std::runtime_error("Invalid prepared source");total+=source.count;}
 // The pinned Sobol generator has 30 direction bits; the scheduler uses signed IDs.
 if(!total||total>(UINT64_C(1)<<30))throw std::runtime_error("A trace must launch between 1 and 1,073,741,824 rays, including all sources and the multiplier");
 for(auto& detector:scene.detectors)if(detector.nx<1||detector.ny<1||!(detector.width>0)||!(detector.height>0))throw std::runtime_error("Invalid prepared detector");
 for(auto& planes:scene.beam_planes)if(!std::is_sorted(planes.begin(),planes.end())||std::any_of(planes.begin(),planes.end(),[](double v){return !std::isfinite(v);}))throw std::runtime_error("Invalid beam sampling planes");
}
}
extern "C" {
OW_EXPORT uintptr_t ow_create(const char* input,size_t length,int threads){try{last_error.clear();if(!engines.empty())throw std::runtime_error("Destroy the previous compiled scene before loading another");if(!input||!length||threads<1||threads>10)throw std::runtime_error("Invalid compiled scene initialization");auto scene=optical::read_scene(Json::parse(input,input+length));validate(scene);auto engine=std::make_unique<Engine>(std::move(scene),size_t(threads));uintptr_t id=reinterpret_cast<uintptr_t>(engine.get());engines.emplace(id,std::move(engine));return id;}catch(const std::exception& e){last_error=e.what();return 0;}catch(...){last_error="Unknown compiled scene initialization error";return 0;}}
OW_EXPORT int ow_trace(uintptr_t id,int beam_enabled,int report_progress=0){try{get(id).trace(beam_enabled!=0,report_progress!=0);return 1;}catch(const std::exception& e){last_error=e.what();auto it=engines.find(id);if(it!=engines.end()){it->second->error=last_error;it->second->result_valid=false;}return 0;}catch(...){last_error="Unknown compiled trace error";return 0;}}
OW_EXPORT int ow_update_placements(uintptr_t id,const char* input,size_t length){try{if(!input||!length)throw std::runtime_error("Missing placement update");get(id).update_placements(Json::parse(input,input+length));return 1;}catch(const std::exception& e){last_error=e.what();auto it=engines.find(id);if(it!=engines.end()){it->second->error=last_error;it->second->result_valid=false;}return 0;}catch(...){last_error="Unknown placement update error";return 0;}}
OW_EXPORT int ow_update_sources(uintptr_t id,const char* input,size_t length){try{if(!input||!length)throw std::runtime_error("Missing source update");get(id).update_sources(Json::parse(input,input+length));return 1;}catch(const std::exception& e){last_error=e.what();auto it=engines.find(id);if(it!=engines.end()){it->second->error=last_error;it->second->result_valid=false;}return 0;}catch(...){last_error="Unknown source update error";return 0;}}
OW_EXPORT int ow_set_active_threads(uintptr_t id,int threads){try{get(id).set_active_threads(size_t(threads));return 1;}catch(const std::exception& e){last_error=e.what();auto it=engines.find(id);if(it!=engines.end())it->second->error=last_error;return 0;}catch(...){last_error="Unknown active-thread setting error";return 0;}}
OW_EXPORT int ow_set_claim_chunk(uintptr_t id,int count){try{get(id).set_claim_chunk(count);return 1;}catch(const std::exception& e){last_error=e.what();auto it=engines.find(id);if(it!=engines.end())it->second->error=last_error;return 0;}catch(...){last_error="Unknown ray claim chunk setting error";return 0;}}
OW_EXPORT void ow_destroy(uintptr_t id){engines.erase(id);}
OW_EXPORT const char* ow_error(uintptr_t id){auto it=engines.find(id);return it==engines.end()||it->second->error.empty()?last_error.c_str():it->second->error.c_str();}
OW_EXPORT const char* ow_metadata(uintptr_t id){auto it=engines.find(id);return it!=engines.end()&&it->second->result_valid?it->second->metadata.c_str():nullptr;}
OW_EXPORT size_t ow_metadata_size(uintptr_t id){auto it=engines.find(id);return it!=engines.end()&&it->second->result_valid?it->second->metadata.size():0;}
OW_EXPORT size_t ow_buffer_count(uintptr_t id){auto it=engines.find(id);return it!=engines.end()&&it->second->result_valid?it->second->buffers.size():0;}
OW_EXPORT const double* ow_buffer_data(uintptr_t id,size_t index){auto it=engines.find(id);return it!=engines.end()&&it->second->result_valid&&index<it->second->buffers.size()?it->second->buffers[index].values.data():nullptr;}
OW_EXPORT size_t ow_buffer_length(uintptr_t id,size_t index){auto it=engines.find(id);return it!=engines.end()&&it->second->result_valid&&index<it->second->buffers.size()?it->second->buffers[index].values.size():0;}
}
