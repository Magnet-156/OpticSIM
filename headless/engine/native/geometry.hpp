#pragma once
#include <array>
#include <vector>
#include <limits>
#include <cstdint>
#include <memory>

namespace optical {
constexpr double INF=std::numeric_limits<double>::infinity();
constexpr double HIT_EPS=1e-9;
struct Vec3 { double x=0,y=0,z=0; double& operator[](int i){return i==0?x:i==1?y:z;} double operator[](int i)const{return i==0?x:i==1?y:z;} };
struct Mat3 { std::array<double,9> v{1,0,0,0,1,0,0,0,1}; double operator()(int i,int j)const{return v[3*i+j];} };
Vec3 operator+(Vec3,Vec3); Vec3 operator-(Vec3,Vec3); Vec3 operator*(Vec3,double); Vec3 operator/(Vec3,double);
double dot(Vec3,Vec3); Vec3 cross(Vec3,Vec3); double norm(Vec3);
// R is local-to-world for column vectors. World-to-local: (point-origin)@R.
Vec3 to_local(Vec3,const Mat3&); Vec3 to_world(Vec3,const Mat3&);

struct Sag {
    double radius=0,conic=0,aperture=1;
    std::array<double,8> coeff{}; int count=0;
    // prepare_sag derives and validates these once, never per ray.
    double c=0,b=0,zmin=0,zmax=0; int convex_sign=1; int eval_count=0;
};
void prepare_sag(Sag&); double sag_q(const Sag&,double); double gradient_q(const Sag&,double);
void certify_lens_separation(const Sag&,const Sag&,double thickness,double radius);
struct CylindricalData {
    double half_x=1,half_y=1,thickness=1;
    Sag front,back;int face=1,side_axis=0,side_sign=-1;
};
void prepare_cylindrical(CylindricalData&);
struct Triangle { Vec3 a,b,c,outward; };
struct Halfspace { Vec3 point,outward; };
struct Bounds { Vec3 low,high; bool valid=false; };
enum class GeometryKind:int { Plane=0,Sphere=1,Conic=2,EvenPolynomial=3,Frustum=4,Polygon=5,Grin9=6,Cylindrical=7 };
enum class ApertureKind:int { Infinite=0,Rectangle=1,Circle=2,Ellipse=3 };
struct Primitive {
    int id=-1,volume=-1; // id = original scene component ordinal; volume = source object index or -1.
    int solid_slot=-1; // optional prepare_scene cache; never substitute for object ID.
    GeometryKind kind=GeometryKind::Plane;
    Vec3 origin; Mat3 R;
    ApertureKind aperture_kind=ApertureKind::Rectangle;
    double width=10,height=10,radius=1,aperture=INF;
    Sag sag;
    double r_front=1,r_back=1,z_front=0,z_back=1;
    std::vector<Triangle> triangles;
    std::shared_ptr<const CylindricalData> cylindrical; // immutable analytic data; no per-ray allocation.
    int grin_face=0;double grin_tx=0,grin_ty=0; // Grin9 radius and z_back define aperture/length.
};
enum class SolidKind:int { Sphere=0,Cylinder=1,Box=2,Lens=3,Polygon=4,Grin9=5,Cylindrical=6 };
struct Solid {
    int id=0,material=0; SolidKind kind=SolidKind::Sphere;
    Vec3 origin; Mat3 R;
    double radius=1,r0=1,r1=1,height=1,half_x=1,half_y=1,thickness=1;
    Sag front,back; std::vector<Halfspace> planes;
    double grin_tx=0,grin_ty=0;
    Bounds local_bounds; // optional exact parsed polygon vertex bounds in object frame.
    Bounds bounds; // conservative rejection only; invalid means exact fallback.
};
struct Ray { Vec3 origin,direction{0,0,1}; bool alive=true; };
struct Hit {
    double t=INF; Vec3 normal,geometric_normal;
    bool hit=false; int primitive=-1,object=-1,before=0,after=0;
};
Hit intersect_local(const Primitive&,Vec3 origin,Vec3 direction);
// Optional acceleration. Re-run after any geometry/pose edit; exact fallback
// remains available without these prepared caches. Polygon bounds come from
// every corresponding primitive triangle vertex, not halfspace anchor points.
void prepare_scene(std::vector<Primitive>&,std::vector<Solid>&);
bool bounds_may_reach(const Bounds&,const Ray&);
Hit intersect(const Primitive&,const Ray&);
Hit intersect_limited(const Primitive& p,const Ray& ray,double absolute_limit,double offset);
bool contains(const Solid&,Vec3 world_point);
int owner(const std::vector<Solid>&,Vec3 world_point);
// Original primitive iteration order; highest object ID breaks <=1e-10 ties.
// Throws on unresolved ownership at 1e-7 and 1.25e-8 mm, or >64 hidden crossings.
Hit intersect_scene(const std::vector<Primitive>&,const std::vector<Solid>&,const Ray&);
// Optional nearest-event variant: after the original geometry returns a first
// hit farther than best+1e-10, skip that component's irrelevant media checks.
// Does not reorder primitives and retains every possible coincident winner.
Hit intersect_scene_nearest(const std::vector<Primitive>&,const std::vector<Solid>&,const Ray&);
}
