#pragma once
#include "geometry.hpp"
#include "physics.hpp"
#include "beam.hpp"
#include "fiber-entrance.hpp"
#include "accelerated.hpp"
#include "json.hpp"
#include "grin.hpp"
#include <string>
#include <chrono>
#include <memory>
namespace optical {
using Json=nlohmann::json;
namespace physics=optical_native;
inline Vec3 read_vec(const Json& j){return {j.at(0).get<double>(),j.at(1).get<double>(),j.at(2).get<double>()};}
inline Json write_vec(Vec3 p){return Json::array({p.x,p.y,p.z});}
inline Mat3 read_mat(const Json& j){Mat3 m;for(int a=0;a<3;a++)for(int b=0;b<3;b++)m.v[3*a+b]=j.at(a).at(b);return m;}
inline Sag read_sag(const Json& j){Sag s;s.radius=j.at("radius");s.conic=j.at("conic");s.aperture=j.at("aperture");const auto c=j.at("coeff").get<std::vector<double>>();s.count=int(c.size());if(s.count>8)throw std::runtime_error("Unsupported coefficient count");std::copy(c.begin(),c.end(),s.coeff.begin());prepare_sag(s);return s;}
inline CylindricalData read_cylindrical(const Json& p){
    CylindricalData c;c.half_x=p.at("half_x");c.half_y=p.at("half_y");c.thickness=p.at("thickness");
    c.front=read_sag(p.at("front"));c.back=read_sag(p.at("back"));c.face=p.value("face",1);
    if(c.face==0){c.side_axis=p.at("side_axis");c.side_sign=p.at("side_sign");}
    prepare_cylindrical(c);return c;
}
struct OpticalSurface {std::string name,interaction;bool planar=false,guiding=false;int volume=-1;double inward_sign=1;std::vector<int> exteriors;int coating=-1;};
struct Constants {double wavelength,n,k;};
struct CompiledCoating {
    std::string kind,name;bool interpolate=false,mirror=false;double wavelength=0;physics::Z substrate{};
    std::vector<physics::Layer> layers;std::vector<physics::ResponseProfile> profiles;physics::Table table;
};
struct Source {
    int object=0,count=0;uint64_t seed=0;std::string name,sampling;double power=0,scale=1;Vec3 origin;Mat3 R;std::map<int,double> params;
    std::vector<double> wavelengths,cdf;Json initial;double fiber_na=-1;bool fiber_radiance=true;
};
struct Detector {
    int object=0,nx=0,ny=0;double width=0,height=0;bool absorb=true,bilinear=true;std::string name;Primitive primitive;
    double fiber_na=-1,fiber_core_index=1.46,fiber_accepted=0,fiber_front=0;uint64_t fiber_eligible=0;
    std::vector<double> xedges,yedges,grid;std::vector<int> touched;uint64_t hits=0;double power=0;
    void reset(){if(grid.size()!=size_t(nx)*ny)grid.assign(size_t(nx)*ny,0);else for(int i:touched)grid[i]=0;touched.clear();hits=0;power=0;fiber_accepted=0;fiber_front=0;fiber_eligible=0;}
    void add(int i,double flux){if(flux>0){if(grid[i]==0)touched.push_back(i);grid[i]+=flux;}}
    void finish(){power=0;std::sort(touched.begin(),touched.end());for(int i:touched)power+=grid[i];}
    void record(Vec3 world,double flux){
        Vec3 p=to_local(world-primitive.origin,primitive.R);hits++;
        if(!bilinear){int x=std::clamp(int(std::upper_bound(xedges.begin(),xedges.end(),p.x)-xedges.begin())-1,0,nx-1),y=std::clamp(int(std::upper_bound(yedges.begin(),yedges.end(),p.y)-yedges.begin())-1,0,ny-1);add(y*nx+x,flux);return;}
        double px=(p.x+width/2)/(width/nx)-.5,py=(p.y+height/2)/(height/ny)-.5;
        int x0=int(std::floor(px)),y0=int(std::floor(py));double wx=px-x0,wy=py-y0;
        for(int y=0;y<2;y++)for(int x=0;x<2;x++){int ix=std::clamp(x0+x,0,nx-1),iy=std::clamp(y0+y,0,ny-1);add(iy*nx+ix,(flux*(x?wx:1-wx))*(y?wy:1-wy));}
    }
};
struct Scene {
    std::vector<Primitive> primitives;std::vector<Solid> solids;std::vector<OpticalSurface> surfaces;std::vector<Source> sources;std::vector<Detector> detectors;
    std::map<int,std::vector<Constants>> materials;std::vector<std::vector<CompiledCoating>> coatings;
    std::array<std::array<uint32_t,30>,5> sobol{};std::array<std::vector<double>,3> beam_planes;int beam_axis=2,max_depth=160;
    Json audit;
    std::map<int,grin::GrinModel> grins;
    Constants material_at(int owner,double wavelength,Vec3 point)const {Constants c=material(owner,wavelength);auto it=grins.find(owner);if(it!=grins.end()){c.n=grin::local_index(it->second,point,wavelength);c.k=0;}return c;}
    SpatialIndex spatial;
    // Frozen only for an immutable Engine. Mutable standalone/test scenes keep
    // using coatings; worker copies share the same const catalogue allocation.
    using CoatingCatalog=std::vector<std::vector<CompiledCoating>>;
    std::shared_ptr<const CoatingCatalog> shared_coatings;
    const CoatingCatalog& coating_data()const{return shared_coatings?*shared_coatings:coatings;}
    void freeze_coatings(){if(!shared_coatings)shared_coatings=std::make_shared<const CoatingCatalog>(std::move(coatings));}
    Constants material(int owner,double wavelength)const {auto it=materials.find(owner);if(it==materials.end())throw std::runtime_error("Unknown material owner");for(auto& c:it->second)if(std::abs(c.wavelength-wavelength)<1e-13)return c;throw std::runtime_error("Material wavelength not prepared");}
};
inline CompiledCoating read_coating(const Json& j){
    CompiledCoating c;c.kind=j.at("kind");c.name=j.value("name","");
    if(c.kind=="response"){
        c.interpolate=j.at("interpolate");
        for(const auto& v:j.at("profiles")){
            physics::ResponseProfile p;p.n1=v.at("n1");p.n2=v.at("n2");p.wavelength_um=v.at("wavelengthUm");p.reverse=v.at("reverse");
            for(auto& s:v.at("samples"))p.samples.push_back({s.at("angle"),s.at("cosine"),s.at("value").get<physics::Values>()});
            for(auto& s:v.at("sections")){
                physics::Section section;section.angle_lo=s.at("angleLo");section.angle_hi=s.at("angleHi");section.coordinate=physics::Coordinate(s.at("coordinate").get<int>());
                auto x=s.at("x").get<std::vector<double>>();section.x_max=x.back();
                for(size_t i=0;i+1<x.size();i++){physics::CubicInterval interval;interval.x=x[i];for(int k=0;k<4;k++)interval.c[k]=s.at("c").at(k).at(i).get<physics::Values>();section.intervals.push_back(interval);}p.sections.push_back(std::move(section));
            }c.profiles.push_back(std::move(p));
        }
    }else{
        c.wavelength=j.at("wavelengthUm");c.mirror=j.at("mirror");
        if(c.kind=="stack"){
            if(!j.at("substrate").is_null())c.substrate=physics::Z(j.at("substrate").at(0),j.at("substrate").at(1));
            for(auto& l:j.at("layers"))c.layers.push_back({physics::Z(l.at("index").at(0),l.at("index").at(1)),l.at("thicknessUm")});
        }else if(c.kind=="table"){
            c.table.wavelengths=j.at("wavelengthsUm").get<std::vector<double>>();auto angles=j.at("anglesDeg").get<std::vector<double>>();
            for(size_t i=angles.size();i-->0;){c.table.cosines.push_back(std::cos(angles[i]*(physics::PI/180)));for(auto& value:j.at("values").at(i))c.table.values.push_back(value.get<physics::TableValue>());}
        }else throw std::runtime_error("Unsupported compiled coating kind");
    }return c;
}
inline void validate_grins(Scene& s);
inline Scene read_scene(const Json& j){
    Scene s;s.audit=j.at("audit");s.max_depth=j.at("options").value("maxDepth",160);s.beam_axis=j.at("beam").at("axis");
    s.sobol=j.at("sobolDirections").get<decltype(s.sobol)>();for(int a=0;a<3;a++)s.beam_planes[a]=j.at("beam").at("planes").at(a).get<std::vector<double>>();
    for(auto it=j.at("materialConstants").begin();it!=j.at("materialConstants").end();++it)for(auto& c:it.value())s.materials[std::stoi(it.key())].push_back({c.at("wavelength"),c.at("n"),c.at("k")});
    for(auto& p:j.at("primitives")){
        Primitive g;g.id=p.at("id");g.volume=p.at("volume");g.origin=read_vec(p.at("origin"));g.R=read_mat(p.at("R"));std::string kind=p.at("kind");
        if(kind=="Plane"){
            g.kind=GeometryKind::Plane;std::string a=p.at("aperture_kind");g.aperture_kind=a=="Rectangle"?ApertureKind::Rectangle:a=="Circle"?ApertureKind::Circle:a=="Ellipse"?ApertureKind::Ellipse:ApertureKind::Infinite;
            g.width=p.value("width",10.);g.height=p.value("height",10.);if(p.contains("aperture")&&!p.at("aperture").is_null())g.aperture=p.at("aperture");
        }else if(kind=="Cylindrical"){g.kind=GeometryKind::Cylindrical;g.cylindrical=std::make_shared<const CylindricalData>(read_cylindrical(p));}
        else if(kind=="Grin9"){g.kind=GeometryKind::Grin9;g.grin_face=p.at("face");g.radius=p.at("radius");g.z_back=p.at("length");g.grin_tx=p.at("tx");g.grin_ty=p.at("ty");}
        else if(kind=="Sphere"){g.kind=GeometryKind::Sphere;g.radius=p.at("radius");if(!p.at("aperture").is_null())g.aperture=p.at("aperture");}
        else if(kind=="Conic"||kind=="EvenPolynomial"){g.kind=kind=="Conic"?GeometryKind::Conic:GeometryKind::EvenPolynomial;g.sag=read_sag(p.at("sag"));}
        else if(kind=="Frustum"){g.kind=GeometryKind::Frustum;g.r_front=p.at("r_front");g.r_back=p.at("r_back");g.z_front=p.at("z_front");g.z_back=p.at("z_back");}
        else if(kind=="Polygon"){g.kind=GeometryKind::Polygon;for(auto& t:p.at("triangles"))g.triangles.push_back({read_vec(t.at("a")),read_vec(t.at("b")),read_vec(t.at("c")),read_vec(t.at("outward"))});}
        else throw std::runtime_error("Unsupported compiled geometry kind");s.primitives.push_back(g);
        OpticalSurface f;f.name=p.at("name");f.interaction=p.at("interaction");f.planar=p.at("beam_planar");f.guiding=p.at("beam_guiding");f.volume=g.volume;f.inward_sign=p.at("inward_sign");f.exteriors=p.at("response_exterior_ids").get<std::vector<int>>();s.surfaces.push_back(f);
    }
    for(auto& p:j.at("solids")){
        Solid g;g.id=p.at("id");g.material=p.at("material");g.origin=read_vec(p.at("origin"));g.R=read_mat(p.at("R"));std::string kind=p.at("kind");
        if(kind=="Cylindrical"){g.kind=SolidKind::Cylindrical;auto c=read_cylindrical(p);g.half_x=c.half_x;g.half_y=c.half_y;g.thickness=c.thickness;g.front=c.front;g.back=c.back;}
        else if(kind=="Grin9"){g.kind=SolidKind::Grin9;g.radius=p.at("radius");g.height=p.at("length");g.grin_tx=p.at("tx");g.grin_ty=p.at("ty");grin::GrinModel model;model.object=g.id;model.coeff=p.at("coefficients").get<std::array<double,5>>();model.radius=g.radius;model.length=g.height;model.max_step=p.at("maxStep");model.tx=g.grin_tx;model.ty=g.grin_ty;model.origin=g.origin;model.R=g.R;if(!s.grins.emplace(g.id,model).second)throw std::runtime_error("Duplicate GRIN object");}
        else if(kind=="Sphere"){g.kind=SolidKind::Sphere;g.radius=p.at("radius");}
        else if(kind=="Cylinder"){g.kind=SolidKind::Cylinder;g.r0=p.at("r0");g.r1=p.at("r1");g.height=p.at("height");}
        else if(kind=="Box"){g.kind=SolidKind::Box;g.half_x=p.at("half_x");g.half_y=p.at("half_y");g.height=p.at("height");}
        else if(kind=="Lens"){g.kind=SolidKind::Lens;g.radius=p.at("radius");g.thickness=p.at("thickness");g.front=read_sag(p.at("front"));g.back=read_sag(p.at("back"));certify_lens_separation(g.front,g.back,g.thickness,g.radius);}
        else if(kind=="Polygon"){g.kind=SolidKind::Polygon;for(auto& f:p.at("planes"))g.planes.push_back({read_vec(f.at("point")),read_vec(f.at("outward"))});if(p.contains("local_bounds")){g.local_bounds.low=read_vec(p.at("local_bounds").at("low"));g.local_bounds.high=read_vec(p.at("local_bounds").at("high"));g.local_bounds.valid=true;}}
        else throw std::runtime_error("Unsupported compiled solid kind");s.solids.push_back(std::move(g));
    }
    for(auto& p:j.at("sources")){
        Source q;q.object=p.at("object");q.name=p.at("name");q.count=p.at("count");q.seed=p.at("seed");q.power=p.at("power");q.scale=p.at("scale");q.origin=read_vec(p.at("origin"));q.R=read_mat(p.at("R"));q.sampling=p.at("sampling");q.wavelengths=p.at("wavelengths").get<std::vector<double>>();q.cdf=p.at("cdf").get<std::vector<double>>();
        for(auto it=p.at("params").begin();it!=p.at("params").end();++it)q.params[std::stoi(it.key())]=it.value();q.initial=p.value("initial",Json());if(p.contains("fiber")&&!p.at("fiber").is_null()){q.fiber_na=p.at("fiber").at("na");q.fiber_radiance=p.at("fiber").at("angular")=="uniform-radiance";}s.sources.push_back(std::move(q));
    }
    for(auto& p:j.at("detectors")){
        Detector d;d.object=p.at("object");d.name=p.at("name");d.width=p.at("width");d.height=p.at("height");d.nx=p.at("nx");d.ny=p.at("ny");d.absorb=p.at("absorb");d.bilinear=p.at("splat")=="bilinear";
        d.xedges=p.at("xEdges").get<std::vector<double>>();d.yedges=p.at("yEdges").get<std::vector<double>>();d.primitive.origin=read_vec(p.at("origin"));d.primitive.R=read_mat(p.at("R"));d.primitive.width=d.width;d.primitive.height=d.height;if(p.contains("fiber")&&!p.at("fiber").is_null()){d.fiber_na=p.at("fiber").at("na");d.fiber_core_index=p.at("fiber").at("coreIndex");d.primitive.aperture_kind=ApertureKind::Circle;d.primitive.aperture=d.width/2;}d.reset();s.detectors.push_back(std::move(d));
    }
    if(j.contains("coatings")){for(auto& p:j.at("coatings")){std::vector<CompiledCoating> entry;if(!p.is_null()){if(p.at("kind")=="catalog")for(auto& wave:p.at("waves"))entry.push_back(read_coating(wave));else entry.push_back(read_coating(p));}s.coatings.push_back(std::move(entry));}}
    if(s.coatings.size()!=s.primitives.size())throw std::runtime_error("Missing prepared coating assignments");prepare_scene(s.primitives,s.solids);validate_grins(s);s.spatial.prepare(s.primitives,s.solids);return s;
}

inline void validate_grins(Scene& scene){
    if(scene.grins.empty())return;
    auto overlap=[](const Bounds& a,const Bounds& b){if(!a.valid||!b.valid)return true;for(int k=0;k<3;k++)if(std::min(a.high[k],b.high[k])-std::max(a.low[k],b.low[k])<=0)return false;return true;};
    auto plane_bounds=[](const Primitive& p){Bounds b;b.valid=true;b.low={INF,INF,INF};b.high={-INF,-INF,-INF};double x,y;
        if(p.kind!=GeometryKind::Plane){b.valid=false;return b;}
        if(p.aperture_kind==ApertureKind::Rectangle||p.aperture_kind==ApertureKind::Ellipse){x=p.width/2;y=p.height/2;}else if(p.aperture_kind==ApertureKind::Circle){x=y=p.aperture;}else {b.valid=false;return b;}
        if(!std::isfinite(x)||!std::isfinite(y)){b.valid=false;return b;}
        for(int i:{-1,1})for(int j:{-1,1}){Vec3 point=to_world({i*x,j*y,0},p.R)+p.origin;for(int a=0;a<3;a++){b.low[a]=std::min(b.low[a],point[a]-1e-7);b.high[a]=std::max(b.high[a],point[a]+1e-7);}}return b;
    };
    for(auto& [id,model]:scene.grins){
        auto solid=std::find_if(scene.solids.begin(),scene.solids.end(),[object_id=id](const Solid& s){return s.id==object_id;});
        if(solid==scene.solids.end()||solid->kind!=SolidKind::Grin9)throw std::runtime_error("GRIN solid/model mismatch");
        model.origin=solid->origin;model.R=solid->R;grin::prepare(model);
        std::array<bool,3> faces{};
        for(const auto& p:scene.primitives)if(p.volume==id){
            if(p.kind!=GeometryKind::Grin9||p.grin_face<0||p.grin_face>2||faces[p.grin_face])throw std::runtime_error("GRIN requires exactly one front, rear and side boundary");faces[p.grin_face]=true;
            if(p.radius!=model.radius||p.z_back!=model.length||p.grin_tx!=model.tx||p.grin_ty!=model.ty||norm(p.origin-model.origin)>1e-9)throw std::runtime_error("GRIN primitive does not match its material frame");
            for(int k=0;k<9;k++)if(std::abs(p.R.v[k]-model.R.v[k])>1e-11)throw std::runtime_error("GRIN primitive rotation does not match its material frame");
        }
        if(!faces[0]||!faces[1]||!faces[2])throw std::runtime_error("Missing GRIN boundary");
        for(const auto& other:scene.solids)if(other.id!=id&&overlap(solid->bounds,other.bounds))throw std::runtime_error("GRIN rod "+std::to_string(id)+": overlapping volumes are unsupported");
        for(const auto& p:scene.primitives)if(p.volume<0&&overlap(solid->bounds,plane_bounds(p)))throw std::runtime_error("GRIN rod "+std::to_string(id)+": unhandled internal surface or uncertified bounds");
        for(const auto& d:scene.detectors)if(overlap(solid->bounds,plane_bounds(d.primitive)))throw std::runtime_error("GRIN rod "+std::to_string(id)+": internal detector is unsupported");
        for(const auto& source:scene.sources)for(double wl:source.wavelengths){double n=grin::local_index(model,to_world({model.radius,0,0},model.R)+model.origin,wl);if(!(n>0))throw std::runtime_error("GRIN index is nonpositive at the aperture");}
    }
}
}
