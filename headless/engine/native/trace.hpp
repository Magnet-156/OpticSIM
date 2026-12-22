#pragma once
#include "scene.hpp"
#include "polarization2.hpp"
#include "prepared-physics.hpp"
#include <sstream>
#include <functional>
#include <string_view>
namespace optical {
struct State {Vec3 position,direction;physics::C3 coherency;physics::Coherency2 coherency2;double flux=0,wavelength=0,n=1,k=0;uint64_t branch_state=0,branch_increment=0;int leg=0;bool display=false;};
struct Path {int source,ray;double wavelength;std::vector<Vec3> points;};
struct Metrics {
 uint64_t launched=0,steps=0,detector_hits=0,unresolved_rays=0;
 double input=0,recorded=0,absorbed=0,escaped=0,truncated=0,unresolved=0,geometry_ms=0,beam_ms=0,physics_ms=0;
 // Compensated energy totals keep millions of small ray contributions from
 // accumulating a population-dependent closure error. Optical ray flux is unchanged.
 std::array<double,6> compensation{};
 static void accumulate(double& sum,double& error,double value){double y=value-error,next=sum+y;error=(next-sum)-y;sum=next;}
 void add_input(double value){accumulate(input,compensation[0],value);}
 void add_recorded(double value){accumulate(recorded,compensation[1],value);}
 void add_absorbed(double value){accumulate(absorbed,compensation[2],value);}
 void add_escaped(double value){accumulate(escaped,compensation[3],value);}
 void add_truncated(double value){accumulate(truncated,compensation[4],value);}
 // Power of rays stopped because one interaction could not be resolved (see
 // UnresolvedRay). It closes the energy balance with absorbed/escaped/truncated.
 void add_unresolved(double value){accumulate(unresolved,compensation[5],value);}
 double residual()const{return input-absorbed-escaped-truncated-unresolved;}
};
#ifdef TRACE_PROFILE
#define TRACE_CLOCK(name) auto name=std::chrono::steady_clock::now()
#define TRACE_ACCUM(field,start) total.field+=std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-start).count()
#else
#define TRACE_CLOCK(name)
#define TRACE_ACCUM(field,start)
#endif
struct GrinSegment {int source,ray,bounce,object;double arc,opl,momentum_error,transport_error;};
struct OpticalPath {int source,ray;double opl;};
// A ray stopped at an interaction the engine cannot resolve (for example an
// ambiguous boundary at a grazing rim, or a non-passive sampled coating
// response). The ray ends there; its remaining power is counted as unresolved.
struct UnresolvedRay {int source,ray,bounce;Vec3 position;std::string reason;};
constexpr size_t UNRESOLVED_EVENT_LIMIT=32;
struct Result {std::vector<GrinSegment> grin_segments;std::vector<OpticalPath> optical_paths;BeamCollector beam;std::vector<Path> paths;Metrics metrics;std::vector<UnresolvedRay> unresolved;double trace_ms=0;};
inline State generate_source(const Scene& scene,const Source& s,uint32_t id,bool reference=false){
    State r;
    if(reference){auto& j=s.initial;r.position=read_vec(j.at("positions").at(id));r.direction=read_vec(j.at("directions").at(id));r.flux=j.at("flux").at(id);r.wavelength=j.at("wavelength").at(id);r.n=j.at("n").at(id);r.k=j.at("k").at(id);r.display=j.at("display").at(id);}
    else {
        std::array<double,5> draws;const uint32_t gray=id^(id>>1);
        if(s.sampling=="sobol")for(int a=0;a<5;a++){uint32_t q=0,g=gray;int bit=0;while(g){if(g&1)q^=scene.sobol[a][bit];g>>=1;bit++;}draws[a]=double(q)/1073741824.;}
        else if(s.sampling=="random")draws={physics::uniform(s.seed,id,0,0,0),physics::uniform(s.seed,id,0,1,0),physics::uniform(s.seed,id,0,0,1),physics::uniform(s.seed,id,0,1,1),physics::uniform(s.seed,id,0,4,0)};
        else throw std::runtime_error("Unsupported source sampling");
        auto p=[&](int i){auto v=s.params.find(i);return v==s.params.end()?0.:v->second;};
        auto pair=[&](int start,bool ellipse){double u=draws[start],v=draws[start+1];return ellipse?std::array<double,2>{std::sqrt(u)*std::cos(2*physics::PI*v),std::sqrt(u)*std::sin(2*physics::PI*v)}:std::array<double,2>{2*u-1,2*v-1};};
        auto xy=pair(0,p(10)==1),ab=pair(2,p(11)==1);
        r.position=to_world({xy[0]*p(6)*s.scale,xy[1]*p(7)*s.scale,0},s.R)+s.origin;
        Vec3 d{ab[0]*std::tan(p(8)*(physics::PI/180)),ab[1]*std::tan(p(9)*(physics::PI/180)),1};d=d/norm(d);r.direction=to_world(d,s.R);
        auto at=s.sampling=="sobol"?std::upper_bound(s.cdf.begin(),s.cdf.end(),draws[4]):std::lower_bound(s.cdf.begin(),s.cdf.end(),draws[4]);
        size_t wi=std::min(size_t(at-s.cdf.begin()),s.wavelengths.size()-1);r.wavelength=s.wavelengths[wi];
        const int batch=std::min(16384,s.count-int(id/16384)*16384);r.flux=s.power/batch;if(batch!=s.count)r.flux*=double(batch)/s.count;
        Constants mat=scene.material_at(owner(scene.solids,r.position),r.wavelength,r.position);r.n=mat.n;r.k=mat.k;
        if(s.fiber_na>=0){if(r.k!=0)throw std::runtime_error("Fiber emission requires a transparent ambient medium");auto f=optical_fiber::cone(draws[2],draws[3],s.fiber_na,r.n,s.fiber_radiance?optical_fiber::Launch::UniformRadiance:optical_fiber::Launch::UniformSolidAngle);r.direction=to_world({f.x,f.y,f.z},s.R);}
        r.display=s.count<=200||physics::pcg32(s.seed,id,0,11)<uint32_t(std::min(double(uint64_t((double(200)/s.count)*4294967296.)),4294967295.));
    }
    r.coherency=physics::unpolarized(r.direction);r.coherency2=physics::project2(r.direction,r.coherency);
    r.branch_increment=(physics::splitmix64(uint64_t(id)*UINT64_C(0x9e3779b97f4a7c15)^(UINT64_C(5)*UINT64_C(0xc2b2ae3d27d4eb4f)))<<1)|1;
    r.branch_state=(r.branch_increment+physics::splitmix64(s.seed))*UINT64_C(6364136223846793005)+r.branch_increment;return r;
}
// These are source births only: never an intersection, propagated field,
// branch result, detector image, or beam statistic. All copies start again at
// bounce zero with identical PCG state, wavelength, input medium and display mask.
using InitialStates=std::vector<std::vector<State>>;
inline InitialStates prepare_initial_states(const Scene& scene,size_t byte_budget=64*1024*1024){
    // A performance allocation budget, never a ray/workload limit. Above it,
    // callers use the unchanged source generator for every full trace.
    size_t remaining=byte_budget;
    for(const Source& source:scene.sources){
        if(source.count<0||size_t(source.count)>remaining/sizeof(State))return {};
        remaining-=size_t(source.count)*sizeof(State);
    }
    InitialStates initial;initial.reserve(scene.sources.size());
    for(const Source& source:scene.sources){
        std::vector<State> states;states.reserve(size_t(source.count));
        for(int id=0;id<source.count;id++)states.push_back(generate_source(scene,source,uint32_t(id),false));
        initial.push_back(std::move(states));
    }
    return initial;
}
// Short-string storage is smaller on wasm32. Build error text only on failure;
// a successful physical check must not allocate a temporary context string.
inline void require_physics(physics::Error e,std::string_view context){if(e!=physics::Error::Ok)throw std::runtime_error(std::string(context)+": "+physics::error_text(e)+" (compiled physical evaluator code "+std::to_string(int(e))+")");}
inline physics::Amplitudes evaluate_coating(const Scene& scene,int index,double wl,double ci,double n1,double n2,bool reverse){
    physics::Amplitudes a;const auto& entries=scene.coating_data()[index];
    for(auto& c:entries){
        if(c.kind=="response"){
            for(auto& p:c.profiles)if(p.reverse==reverse&&std::abs(p.wavelength_um-wl)<1e-13){require_physics(physics::response(p,wl,ci,n1,n2,reverse,c.interpolate,false,a),c.name);return a;}
        }else if(std::abs(c.wavelength-wl)<1e-13){
            if(c.kind=="table")require_physics(physics::table(c.table,wl,ci,n1,n2,c.mirror,a),c.name);
            else require_physics(physics::stack(n1,c.mirror?c.substrate:physics::Z(n2,0),c.layers.data(),c.layers.size(),wl,ci,c.mirror,reverse,a),c.name);
            return a;
        }
    }
    throw std::runtime_error("Coating wavelength or direction is not prepared");
}
// Apply M*C*M^T without materializing each four-index product. Both
// transforms retain the full complex coherency, including S/P relative phase.
inline physics::C3 transform_coherency(const Mat3& M,const physics::C3& C){
    physics::C3 temp{},out{};
    for(int i=0;i<3;++i)for(int j=0;j<3;++j)for(int k=0;k<3;++k)temp[3*i+j]+=M(i,k)*C[3*k+j];
    for(int i=0;i<3;++i)for(int j=0;j<3;++j)for(int k=0;k<3;++k)out[3*i+j]+=temp[3*i+k]*M(j,k);
    return out;
}
struct RayRange {int begin=0,end=0;};
inline Result trace(Scene& scene,bool beam_enabled=true,bool reference_initial=false,std::function<RayRange()> claim={},bool join_deferred=false,const InitialStates* initial_states=nullptr,std::vector<BeamCollector::CurvePiece>* reusable_curve_storage=nullptr,bool immediate_beam=false){
    const auto begin=std::chrono::steady_clock::now();Result result;result.beam=BeamCollector(scene.beam_axis,scene.beam_planes);result.beam.enabled=beam_enabled;if(immediate_beam)result.beam.defer_planes=false;
    // Only allocation capacity is reused. Clear any interrupted frame's items
    // before borrowing storage; every accepted polynomial is regenerated below.
    // If tracing throws, this temporary Result owns and destroys the storage.
    if(reusable_curve_storage){reusable_curve_storage->clear();result.beam.curve_pieces.swap(*reusable_curve_storage);}
    auto& total=result.metrics;for(auto& d:scene.detectors)d.reset();
    const PreparedPhysics prepared(scene);
    grin::GrinCurve curve; // Reused for one worker ray; no propagated-state cache.
    auto run_ray=[&](const Source& source,int id){
            State r=initial_states&&!reference_initial
                ?initial_states->at(size_t(&source-scene.sources.data())).at(size_t(id))
                :generate_source(scene,source,id,reference_initial);Path path{source.object,id,r.wavelength,{}};if(r.display)path.points.push_back(r.position);
            const PreparedWave& wave=prepared.wave(r.wavelength);
            bool alive=true,opl_seen=false,unresolved=false;double optical_path=0;int bounce=0;
            // An interaction this ray cannot resolve ends the ray only; the trace
            // continues and reports the power and the first events.
            try{
            for(;bounce<scene.max_depth&&alive;bounce++){
                const uint32_t x=uint32_t(((r.branch_state>>18)^r.branch_state)>>27),rotation=uint32_t(r.branch_state>>59);
                const double branch_draw=double((x>>rotation)|(x<<((-rotation)&31)))/4294967296.;r.branch_state=r.branch_state*UINT64_C(6364136223846793005)+r.branch_increment;
                total.steps++;Vec3 incoming=r.direction;
                TRACE_CLOCK(geometry_start);
                Hit hit;bool curved=false;const grin::GrinModel* rod=nullptr;
                if(!scene.grins.empty()){
                    const int owner_id=owner(scene.solids,r.position+r.direction*1e-8);auto found=scene.grins.find(owner_id);if(found!=scene.grins.end())rod=&found->second;
                }
                if(rod){
                    const double start_index=grin::local_index(*rod,r.position,r.wavelength);if(std::abs(start_index-r.n)>1e-10||r.k!=0)throw std::runtime_error("GRIN entry medium is unresolved; move a source off the material boundary");
                    grin::propagate(*rod,r.position,r.direction,r.wavelength,curve);
                    result.beam.curve(source.object,r.leg,curve,r.flux,bounce==0);
                    #ifdef TRACE_POLARIZATION2
                    physics::C3 C=physics::expand2(r.coherency2);
                    #else
                    physics::C3 C=r.coherency;
                    #endif
                    Mat3 P;for(int i=0;i<3;i++)for(int j=0;j<3;j++)P.v[3*i+j]=(i==j?1.:0.)-curve.direction[i]*curve.direction[j];
                    const auto rotated=transform_coherency(curve.Q,C);auto projected=transform_coherency(P,rotated);
                    const double weight=(projected[0]+projected[4]+projected[8]).real();if(!std::isfinite(weight)||!(weight>0))throw std::runtime_error("GRIN polarization transport lost its physical state");for(auto& c:projected)c/=weight;
                    #ifdef TRACE_POLARIZATION2
                    r.coherency2=physics::project2(curve.direction,projected);
                    #else
                    r.coherency=projected;
                    #endif
                    if(r.display)for(size_t pi=0;pi<curve.pieces.size();pi++){const auto& piece=curve.pieces[pi];for(int k=1;k<=4;k++){if(pi+1==curve.pieces.size()&&k==4)continue;path.points.push_back(piece.position(piece.end*(double(k)/4)));}}
                    r.position=curve.position;r.direction=curve.direction;r.n=curve.local_n;r.k=0;incoming=r.direction;curved=true;
                    const int before=owner(scene.solids,r.position-r.direction*1e-7),after=owner(scene.solids,r.position+r.direction*1e-7);
                    if(before!=rod->object||before!=owner(scene.solids,r.position-r.direction*1.25e-8)||after!=owner(scene.solids,r.position+r.direction*1.25e-8)||before==after)throw std::runtime_error("GRIN boundary ownership is unresolved at existing geometry tolerances");
                    int primitive=-1;for(size_t i=0;i<scene.primitives.size();i++)if(scene.primitives[i].volume==rod->object&&scene.primitives[i].kind==GeometryKind::Grin9&&scene.primitives[i].grin_face==curve.face){primitive=int(i);break;}
                    if(primitive<0)throw std::runtime_error("GRIN boundary primitive is missing");
                    hit={0,dot(incoming,curve.inward)>0?curve.inward*-1:curve.inward,curve.inward,true,primitive,rod->object,before,after};
                    optical_path+=curve.opl;opl_seen=true;result.grin_segments.push_back({source.object,id,bounce,rod->object,curve.arc,curve.opl,curve.pz_error,curve.transport_error});
                }else{
                    #ifdef TRACE_SPATIAL
                    hit=scene.spatial.intersect(scene.primitives,scene.solids,{r.position,r.direction,true});
                    #elif defined(TRACE_NEAREST)
                    hit=intersect_scene_nearest(scene.primitives,scene.solids,{r.position,r.direction,true});
                    #else
                    hit=intersect_scene(scene.primitives,scene.solids,{r.position,r.direction,true});
                    #endif
                }
                double dt=INF;int di=-1;
                if(!curved)for(size_t i=0;i<scene.detectors.size();i++){Hit h=intersect(scene.detectors[i].primitive,{r.position,r.direction,true});if(h.hit&&h.t<dt){dt=h.t;di=int(i);}}
                bool detector_first=di>=0&&(!hit.hit||dt<hit.t);double end=std::min(hit.t,dt);
                TRACE_ACCUM(geometry_ms,geometry_start);TRACE_CLOCK(beam_start);
                if(!curved)result.beam.segment(source.object,r.leg,r.position,r.direction,r.flux,r.k,r.wavelength,end,bounce==0);
                TRACE_ACCUM(beam_ms,beam_start);TRACE_CLOCK(physics_start);
                if(!hit.hit&&di<0){total.add_escaped(r.flux);if(r.display)path.points.push_back(r.position);alive=false;break;}
                if(!scene.grins.empty()&&!curved){optical_path+=r.n*end;opl_seen=true;}
                double loss=0,after=0;require_physics(physics::attenuation(r.flux,r.k,r.wavelength,end,after,loss),"Bulk attenuation");total.add_absorbed(loss);r.flux=after;
                r.position=r.position+incoming*end;if(r.display)path.points.push_back(r.position);
                if(detector_first){
                    auto& det=scene.detectors[di];
                    if(det.fiber_na>=0){
                        if(r.k!=0)throw std::runtime_error("Fiber entrance requires a transparent ambient medium");
                        Vec3 outward=to_world({0,0,1},det.primitive.R);
                        #ifdef TRACE_POLARIZATION2
                        auto entrance=optical_fiber::entrance({r.direction.x,r.direction.y,r.direction.z},{outward.x,outward.y,outward.z},r.n,det.fiber_core_index,det.fiber_na,r.flux,r.coherency2);
                        #else
                        auto entrance=optical_fiber::entrance({r.direction.x,r.direction.y,r.direction.z},{outward.x,outward.y,outward.z},r.n,det.fiber_core_index,det.fiber_na,r.flux,r.coherency);
                        #endif
                        det.fiber_accepted+=entrance.accepted;det.fiber_front+=entrance.front_incident;if(entrance.na_eligible_incident>0)det.fiber_eligible++;
                    }
                    // Recorded after the fibre entrance, so a ray stopped there is not also counted as detected.
                    det.record(r.position,r.flux);total.detector_hits++;
                    if(det.absorb){total.add_absorbed(r.flux);alive=false;}
                }else{
                    const int index=hit.primitive;const auto& surface=scene.surfaces[index];
                    if(surface.interaction=="absorbing"){total.add_absorbed(r.flux);r.flux=0;alive=false;}
                    else if(surface.interaction=="reflective"){
                        #ifdef TRACE_POLARIZATION2
                        physics::pec2(incoming,hit.normal,r.coherency2,r.direction);
                        #else
                        physics::C3 c;physics::pec(incoming,hit.normal,r.coherency,r.direction,c);r.coherency=c;
                        #endif
                        if(r.flux>0)r.leg=result.beam.turn(source.object,r.leg,index,r.position,incoming,r.direction,r.flux,surface.planar,false,true,r.flux);
                    }else{
                        const auto m1=prepared.material_at(wave,hit.before,r.position),m2=prepared.material_at(wave,hit.after,r.position);
                        double dn=dot(incoming,hit.geometric_normal),ci=std::clamp(std::abs(dn),0.,1.);const bool reverse=dn*surface.inward_sign<0;
                        const bool coated=!scene.coating_data()[index].empty();physics::Amplitudes amplitudes;
                        if(!surface.exteriors.empty()){
                            auto exterior=[&](int owner){return std::find(surface.exteriors.begin(),surface.exteriors.end(),owner)!=surface.exteriors.end();};
                            bool entering=exterior(hit.before)&&hit.after==surface.volume,leaving=hit.before==surface.volume&&exterior(hit.after);
                            if(!(entering||leaving)||reverse!=leaving)throw std::runtime_error(surface.name+": sampled coating physical boundary does not match calibration");
                        }
                        if(coated)amplitudes=prepared.evaluate(wave,index,ci,m1.n,m2.n,reverse);
                        else require_physics(physics::bare_amplitudes(m1.n,m2.n,ci,amplitudes),surface.name);
                        physics::Transport outgoing;
                        #ifdef TRACE_POLARIZATION2
                        require_physics(physics::transport2(incoming,hit.geometric_normal,m1.n,m2.n,r.coherency2,amplitudes,r.flux,branch_draw,coated,outgoing),surface.name);
                        #else
                        physics::Branches branches;require_physics(physics::branches(incoming,hit.geometric_normal,m1.n,m2.n,r.coherency,amplitudes,branches,!coated),surface.name);
                        require_physics(physics::transport(branches,r.flux,branch_draw,outgoing,coated),surface.name);
                        #endif
                        const double prior_flux=r.flux;total.add_absorbed(outgoing.surface_absorbed);r.flux=outgoing.flux;r.direction=outgoing.direction;alive=outgoing.alive;
                        #ifndef TRACE_POLARIZATION2
                        r.coherency=outgoing.c;
                        #endif
                        int components=0;for(int a=0;a<3;a++)components+=std::abs(hit.geometric_normal[a])>1e-8;
                        if((outgoing.reflected||(surface.planar&&components>1))&&alive&&r.flux>0)r.leg=result.beam.turn(source.object,r.leg,index,r.position,incoming,r.direction,r.flux,surface.planar,surface.guiding&&hit.before==surface.volume,outgoing.reflected,prior_flux);
                        auto next=outgoing.reflected?m1:m2;r.n=next.n;r.k=next.k;
                    }
                }
                if(alive&&bounce+1>=scene.max_depth){total.add_truncated(r.flux);alive=false;if(r.display)path.points.push_back(r.position);}
                TRACE_ACCUM(physics_ms,physics_start);
            }
            }catch(const std::exception& error){
                unresolved=true;alive=false;total.add_unresolved(r.flux);total.unresolved_rays++;
                if(result.unresolved.size()<UNRESOLVED_EVENT_LIMIT)result.unresolved.push_back({source.object,id,bounce,r.position,error.what()});
                if(r.display)path.points.push_back(r.position);
            }
            if(opl_seen&&!unresolved)result.optical_paths.push_back({source.object,id,optical_path});
            if(r.display&&path.points.size()>1)result.paths.push_back(std::move(path));
    };
    if(!claim){for(const Source& source:scene.sources){total.launched+=source.count;total.add_input(source.power);for(int id=0;id<source.count;id++)run_ray(source,id);}}
    else {while(true){const RayRange range=claim();if(range.end<=range.begin)break;for(int global=range.begin;global<range.end;global++){int id=global;const Source* selected=nullptr;for(auto& source:scene.sources){if(id<source.count){selected=&source;break;}id-=source.count;}if(!selected)throw std::runtime_error("Invalid claimed ray range");total.launched++;total.add_input(selected->power/selected->count);run_ray(*selected,id);}}}
    if(!join_deferred)result.beam.complete_local();
    for(auto& d:scene.detectors){d.finish();total.add_recorded(d.power);}
    double residual=total.residual();if(!std::isfinite(residual)||std::abs(residual)/total.input>1e-8)throw std::runtime_error("Compiled trace failed power conservation");
    result.trace_ms=std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-begin).count();return result;
}
inline std::vector<std::map<int,std::vector<int>>> shared_beam_axes(const std::vector<Result>& results){
    using Key=std::pair<int,std::vector<int>>;std::map<Key,Vec3> sums;
    for(const auto& result:results)for(auto& [source,s]:result.beam.sources)for(size_t i=0;i<s.legs.size();i++)if(s.legs[i]&&s.legs[i]->finite_seen){auto key=Key{source,result.beam.histories[i]};sums[key]=sums[key]+s.legs[i]->orientation;}
    std::vector<std::map<int,std::vector<int>>> axes(results.size());
    for(size_t worker=0;worker<results.size();worker++){const auto& result=results[worker];for(auto& [source,s]:result.beam.sources){auto& choices=axes[worker][source];choices.assign(s.legs.size(),-1);for(size_t i=0;i<s.legs.size();i++)if(s.legs[i]){auto it=sums.find(Key{source,result.beam.histories[i]});if(it!=sums.end())choices[i]=BeamCollector::dominant(it->second);}}}
    return axes;
}
template<class Moment> inline Json moment_json(const Moment& m,int dimensions=2){
    Json cov=Json::array(),mean=Json::array(),sigma=Json::array(),diameter=Json::array();double radius=0;
    for(int i=0;i<dimensions;i++){Json row=Json::array();for(int j=0;j<dimensions;j++)row.push_back(m.cov(i,j)/m.w);cov.push_back(row);mean.push_back(m.mean[i]);double variance=m.cov(i,i)/m.w;double sd=std::sqrt(std::max(variance,0.));sigma.push_back(sd);diameter.push_back(4*sd);radius+=variance;}
    return {{"crossings",m.count},{"power",m.w},{"weightEffectiveCrossings",m.w*m.w/m.w2},{"centroid",mean},{"covariance",cov},{"sigma",sigma},{"diameter4Sigma",diameter},{"rmsRadius",std::sqrt(radius)}};
}
inline Json result_json(const Scene& scene,const Result& r){
    auto& m=r.metrics;Json output={{"elapsedMs",r.trace_ms},{"metrics",{{"launched",m.launched},{"inputPower",m.input},{"recordedPower",m.recorded},{"absorbedPower",m.absorbed},{"escapedPower",m.escaped},{"truncatedPower",m.truncated},{"unresolvedPower",m.unresolved},{"unresolvedRays",m.unresolved_rays},{"energyResidual",m.residual()}}},{"steps",m.steps},{"beamCrossingOperations",r.beam.crossing_operations}};
    output["unresolved"]=Json::array();for(const auto& u:r.unresolved)output["unresolved"].push_back({{"source",u.source},{"rayId",u.ray},{"bounce",u.bounce},{"position",write_vec(u.position)},{"reason",u.reason}});
    if(!scene.grins.empty()){
        output["sources"]=Json::array();for(const auto& source:scene.sources){Json item={{"object",source.object},{"gradientSegments",Json::array()},{"finiteOpticalPaths",Json::object()}};
            for(const auto& g:r.grin_segments)if(g.source==source.object)item["gradientSegments"].push_back({{"rayId",g.ray},{"bounce",g.bounce},{"object",g.object},{"arcLength",g.arc},{"opticalPath",g.opl},{"momentumError",g.momentum_error},{"transportError",g.transport_error}});
            for(const auto& p:r.optical_paths)if(p.source==source.object)item["finiteOpticalPaths"][std::to_string(p.ray)]=p.opl;output["sources"].push_back(std::move(item));
        }
    }
    output["paths"]=Json::array();for(auto& p:r.paths){Json points=Json::array();for(auto v:p.points)points.push_back(write_vec(v));output["paths"].push_back({{"source",p.source},{"rayId",p.ray},{"wavelength",p.wavelength},{"points",points}});}
    output["detectors"]=Json::array();
    for(auto& d:scene.detectors){
        const double area=(d.width/d.nx)*(d.height/d.ny);Json grid=Json::array();std::vector<double> xs,ys;for(int x=0;x<d.nx;x++)xs.push_back(.5*(d.xedges[x]+d.xedges[x+1]));for(int y=0;y<d.ny;y++)ys.push_back(.5*(d.yedges[y]+d.yedges[y+1]));
        double weight=0,cx=0,cy=0;for(int y=0;y<d.ny;y++){std::vector<double> row;for(int x=0;x<d.nx;x++){double w=d.grid[size_t(y)*d.nx+x]/area;row.push_back(w);weight+=w;cx+=w*xs[x];cy+=w*ys[y];}grid.push_back(row);}Json centroid={nullptr,nullptr};Json rms=nullptr;
        if(weight>0){cx/=weight;cy/=weight;double variance=0;for(int y=0;y<d.ny;y++)for(int x=0;x<d.nx;x++)variance+=(d.grid[size_t(y)*d.nx+x]/area)*((xs[x]-cx)*(xs[x]-cx)+(ys[y]-cy)*(ys[y]-cy));centroid={cx,cy};rms=std::sqrt(variance/weight);}
        output["detectors"].push_back({{"object",d.object},{"power",d.power},{"hits",d.hits},{"grid",grid},{"x",xs},{"y",ys},{"centroid",centroid},{"rmsRadius",rms},{"width",d.width},{"height",d.height}});
        if(d.fiber_na>=0)output["detectors"].back()["fiber"]={{"acceptedPower",d.fiber_accepted},{"frontPower",d.fiber_front},{"eligibleHits",d.fiber_eligible},{"notAcceptedPower",d.power-d.fiber_accepted}};
    }
    Json beam={{"axis",r.beam.global_axis},{"planes",r.beam.planes[r.beam.global_axis]},{"rows",Json::array()},{"pathRows",Json::array()},{"legs",{{"rows",Json::array()},{"faces",Json::array()},{"histories",Json::array()},{"planes",r.beam.planes}}}};
    for(auto& history:r.beam.histories){Json names=Json::array();for(int step:history)names.push_back(scene.surfaces[step/2].name+(step%2?" R":" T"));beam["legs"]["histories"].push_back(names);}
    auto dominant=[](Vec3 orientation){int a=0;for(int i=1;i<3;i++)if(orientation[i]>orientation[a])a=i;return a;};
    for(auto& [source,s]:r.beam.sources){
        for(int which=0;which<2;which++)for(int sign=0;sign<2;sign++){
            const auto& rows=(which?s.finite:s.global).signs[sign];for(size_t j=0;j<rows.size();j++)if(rows[j].count){Json row=moment_json(rows[j]);row["source"]=source;row["direction"]=sign?1:-1;row["position"]=r.beam.planes[r.beam.global_axis][j];beam[which?"pathRows":"rows"].push_back(row);}
        }
        for(size_t leg=0;leg<s.legs.size();leg++){
            if(!s.legs[leg]||!s.legs[leg]->finite_seen)continue;const auto& l=*s.legs[leg];int axis=dominant(l.orientation);for(int sign=0;sign<2;sign++)for(size_t j=0;j<l.axis[axis].signs[sign].size();j++){
                const auto& row=l.axis[axis].signs[sign][j];if(!row.count)continue;Json value=moment_json(row);value["source"]=source;value["leg"]=leg;value["axis"]=axis;value["transverseAxes"]=axis==0?Json{1,2}:axis==1?Json{0,2}:Json{0,1};value["direction"]=sign?1:-1;value["position"]=r.beam.planes[axis][j];beam["legs"]["rows"].push_back(value);
            }
        }
        for(auto& [key,face]:s.faces){int parent=key[0],leg=key[1],side=key[2],axis=key[3];int target=side?leg:parent;if(size_t(target)>=s.legs.size()||!s.legs[target]||!s.legs[target]->finite_seen||axis!=dominant(s.legs[target]->orientation))continue;Json value=moment_json(face.moments,3);value["source"]=source;value["parent"]=parent;value["leg"]=leg;value["side"]=side?"start":"end";value["axis"]=axis;value["direction"]=key[4];value["surface"]=scene.surfaces[face.primitive].name;value["low"]=write_vec(face.low);value["high"]=write_vec(face.high);beam["legs"]["faces"].push_back(value);}
    }output["beam"]=beam;return output;
}
}
