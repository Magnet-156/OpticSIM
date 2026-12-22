#include "geometry.hpp"
#include "boundary-media.hpp"
#include <cmath>
#include <algorithm>
#include <stdexcept>
#include <string>
#include <cstring>

namespace optical {
Vec3 operator+(Vec3 a,Vec3 b){return {a.x+b.x,a.y+b.y,a.z+b.z};}
Vec3 operator-(Vec3 a,Vec3 b){return {a.x-b.x,a.y-b.y,a.z-b.z};}
Vec3 operator*(Vec3 a,double s){return {a.x*s,a.y*s,a.z*s};}
Vec3 operator/(Vec3 a,double s){return {a.x/s,a.y/s,a.z/s};}
double dot(Vec3 a,Vec3 b){return (a.x*b.x+a.y*b.y)+a.z*b.z;}
Vec3 cross(Vec3 a,Vec3 b){return {a.y*b.z-a.z*b.y,a.z*b.x-a.x*b.z,a.x*b.y-a.y*b.x};}
double norm(Vec3 a){return std::sqrt(dot(a,a));}
Vec3 to_local(Vec3 p,const Mat3& R){return {(p.x*R(0,0)+p.y*R(1,0))+p.z*R(2,0),(p.x*R(0,1)+p.y*R(1,1))+p.z*R(2,1),(p.x*R(0,2)+p.y*R(1,2))+p.z*R(2,2)};}
Vec3 to_world(Vec3 p,const Mat3& R){return {(p.x*R(0,0)+p.y*R(0,1))+p.z*R(0,2),(p.x*R(1,0)+p.y*R(1,1))+p.z*R(1,2),(p.x*R(2,0)+p.y*R(2,1))+p.z*R(2,2)};}

static double outward(double x,bool up){
    if(std::isnan(x))return x;
    if(x==0)return up?std::numeric_limits<double>::denorm_min():-std::numeric_limits<double>::denorm_min();
    if((up&&x==INF)||(!up&&x==-INF))return x;
    std::uint64_t bits;std::memcpy(&bits,&x,sizeof(bits));if((x>0)==up)++bits;else --bits;std::memcpy(&x,&bits,sizeof(bits));return x;
}
static Bounds world_bounds(Vec3 low,Vec3 high,Vec3 origin,const Mat3& R){
    Bounds result;double size=1,orth_error=0;
    for(int i=0;i<3;++i){if(!std::isfinite(low[i])||!std::isfinite(high[i])||low[i]>high[i]||!std::isfinite(origin[i]))return result;size=std::max(size,std::max(std::abs(low[i]),std::abs(high[i])));
        for(int j=0;j<3;++j){double product=(R(0,i)*R(0,j)+R(1,i)*R(1,j))+R(2,i)*R(2,j);if(!std::isfinite(product))return result;orth_error=std::max(orth_error,std::abs(product-(i==j?1.:0.)));}}
    if(orth_error>1e-10)return result;double padding=1e-6+(1e-11+16*orth_error+128*std::numeric_limits<double>::epsilon())*size;
    for(int i=0;i<3;++i){low[i]=outward(low[i]-padding,false);high[i]=outward(high[i]+padding,true);}result.low=origin;result.high=origin;
    for(int j=0;j<3;++j)for(int i=0;i<3;++i){double a=R(i,j)*low[j],b=R(i,j)*high[j];result.low[i]=outward(result.low[i]+outward(std::min(a,b),false),false);result.high[i]=outward(result.high[i]+outward(std::max(a,b),true),true);}
    result.valid=true;for(int i=0;i<3;++i)result.valid&=std::isfinite(result.low[i])&&std::isfinite(result.high[i]);return result;
}
void prepare_scene(std::vector<Primitive>& primitives,std::vector<Solid>& solids){
    for(auto& s:solids){Vec3 lo,hi;bool known=true;switch(s.kind){
        case SolidKind::Grin9:{double z=s.radius*std::hypot(s.grin_tx,s.grin_ty);lo={-s.radius,-s.radius,-z};hi={s.radius,s.radius,s.height};break;}
        case SolidKind::Sphere:lo={-s.radius,-s.radius,-s.radius};hi={s.radius,s.radius,s.radius};break;
        case SolidKind::Cylinder:{double r=std::max(std::abs(s.r0),std::abs(s.r1));lo={-r,-r,0};hi={r,r,s.height};break;}
        case SolidKind::Box:lo={-s.half_x,-s.half_y,0};hi={s.half_x,s.half_y,s.height};break;
        case SolidKind::Cylindrical:lo={-s.half_x,-s.half_y,s.front.zmin};hi={s.half_x,s.half_y,s.thickness+s.back.zmax};break;
        case SolidKind::Lens:lo={-s.radius,-s.radius,s.front.zmin};hi={s.radius,s.radius,s.thickness+s.back.zmax};break;
        case SolidKind::Polygon:{if(s.local_bounds.valid){lo=s.local_bounds.low;hi=s.local_bounds.high;break;}lo={INF,INF,INF};hi={-INF,-INF,-INF};bool found=false;for(const auto& p:primitives)if(p.volume==s.id&&p.kind==GeometryKind::Polygon){
            // Imported POB groups share the object frame. Any differing frame
            // fails open rather than guessing a triangle-frame conversion.
            bool same=p.origin.x==s.origin.x&&p.origin.y==s.origin.y&&p.origin.z==s.origin.z&&p.R.v==s.R.v;if(!same){known=false;break;}
            for(const auto& t:p.triangles)for(Vec3 v:{t.a,t.b,t.c}){found=true;for(int j=0;j<3;++j){lo[j]=std::min(lo[j],v[j]);hi[j]=std::max(hi[j],v[j]);}}
        }known&=found;break;}}
        s.bounds=known?world_bounds(lo,hi,s.origin,s.R):Bounds{};
        if(s.kind==SolidKind::Polygon&&s.bounds.valid){
            for(const auto& p:primitives)if(p.volume==s.id&&p.kind==GeometryKind::Polygon){
                Vec3 a{INF,INF,INF},b{-INF,-INF,-INF};
                for(const auto& t:p.triangles)for(Vec3 v:{t.a,t.b,t.c})for(int j=0;j<3;++j){a[j]=std::min(a[j],v[j]);b[j]=std::max(b[j],v[j]);}
                Bounds face=world_bounds(a,b,p.origin,p.R);if(!face.valid){s.bounds.valid=false;break;}
                for(int j=0;j<3;++j){s.bounds.low[j]=std::min(s.bounds.low[j],face.low[j]);s.bounds.high[j]=std::max(s.bounds.high[j],face.high[j]);}
            }
        }
    }
    for(auto& p:primitives){p.solid_slot=-1;for(std::size_t i=0;i<solids.size();++i)if(solids[i].id==p.volume){p.solid_slot=int(i);break;}}
}
struct SlabRay {Vec3 inverse_low,inverse_high;bool finite=true;explicit SlabRay(const Ray& ray){for(int i=0;i<3;++i){finite&=std::isfinite(ray.origin[i])&&std::isfinite(ray.direction[i]);double d=ray.direction[i],v=d==0?0:1/d;inverse_low[i]=outward(v,false);inverse_high[i]=outward(v,true);}}};
static bool bounds_interval(const Bounds& b,const Ray& ray,const SlabRay& slab,double& enter){
    enter=0;if(!b.valid)return true;if(!ray.alive)return false;if(!slab.finite)return true;double leave=INF;
    for(int i=0;i<3;++i){double o=ray.origin[i],d=ray.direction[i];if(d==0){if(o<b.low[i]||o>b.high[i])return false;continue;}
        double a=outward(b.low[i]-o,false),c=outward(b.high[i]-o,true),near_n=d>0?a:c,far_n=d>0?c:a,near,far;
        if(std::isfinite(slab.inverse_low[i])&&std::isfinite(slab.inverse_high[i])){near=outward(near_n*(near_n>=0?slab.inverse_low[i]:slab.inverse_high[i]),false);far=outward(far_n*(far_n>=0?slab.inverse_high[i]:slab.inverse_low[i]),true);}
        else {near=outward(near_n/d,false);far=outward(far_n/d,true);}
        enter=std::max(enter,near);leave=std::min(leave,far);if(leave<enter)return false;
    }return true;
}
bool bounds_may_reach(const Bounds& b,const Ray& ray){double enter;return bounds_interval(b,ray,SlabRay(ray),enter);}

double sag_q(const Sag& s,double q){
    if(s.c==0&&s.eval_count==0)return q*0.;
    const double v=s.c*q/(1+std::sqrt(std::max(1-s.b*q,0.)));
    double poly=0;for(int i=s.eval_count-1;i>=0;--i)poly=poly*q+s.coeff[i];return v+q*poly;
}
double gradient_q(const Sag& s,double q){
    const double v=s.c/(2*std::sqrt(std::max(1-s.b*q,1e-30)));
    double poly=0;for(int j=s.eval_count;j>0;--j)poly=poly*q+j*s.coeff[j-1];return v+poly;
}
void prepare_sag(Sag& s){
    if(s.count<0||s.count>8||!(s.aperture>0)||!std::isfinite(s.aperture)||!std::isfinite(s.conic))throw std::runtime_error("Invalid even-asphere parameters");
    for(int i=0;i<s.count;++i)if(!std::isfinite(s.coeff[i]))throw std::runtime_error("Invalid even-asphere coefficients");
    s.eval_count=0;for(int i=0;i<s.count;++i)if(s.coeff[i]!=0)s.eval_count=i+1;
    s.c=s.radius==0||!std::isfinite(s.radius)?0:1/s.radius;s.b=(1+s.conic)*s.c*s.c;const double Q=s.aperture*s.aperture;
    if(1-s.b*Q<=0)throw std::runtime_error("Asphere aperture touches/exceeds singular conic domain");
    auto bounds=[&](double power,bool radial){
        double e=s.c/std::pow(1-s.b*Q,power),lo=std::min(s.c,e),hi=std::max(s.c,e);
        for(int j=1;j<=s.count;++j){double factor=radial?2*j*(2*j-1):2*j;double v=factor*s.coeff[j-1]*std::pow(Q,j-1);lo+=j>1?std::min(0.,v):v;hi+=j>1?std::max(0.,v):v;}
        return std::array<double,2>{lo,hi};
    };
    auto tr=bounds(.5,false),rd=bounds(1.5,true);
    if(std::min(tr[0],rd[0])>=0)s.convex_sign=1;else if(std::max(tr[1],rd[1])<=0)s.convex_sign=-1;else throw std::runtime_error("Nonconvex polynomial asphere needs certified general solver");
    double edge=sag_q(s,Q);s.zmin=std::min(0.,edge);s.zmax=std::max(0.,edge);
}
void certify_lens_separation(const Sag& f,const Sag& b,double t,double r){
    constexpr double tol=1e-10;if(t<=tol||r<=0)throw std::runtime_error("Lens thickness and aperture must be positive");
    std::vector<std::array<double,2>> work{{0,r*r}};
    for(int depth=0;depth<52;++depth){std::vector<std::array<double,2>> next;
        for(auto x:work){double f0=sag_q(f,x[0]),f1=sag_q(f,x[1]),b0=sag_q(b,x[0]),b1=sag_q(b,x[1]);
            if(t+b0-f0<=tol||t+b1-f1<=tol)throw std::runtime_error("Lens front/back surfaces cross or touch within aperture");
            if(t+std::min(b0,b1)-std::max(f0,f1)>tol)continue;
            double mid=(x[0]+x[1])/2;if(mid<=x[0]||mid>=x[1])throw std::runtime_error("Lens separation uncertified");
            next.push_back({x[0],mid});next.push_back({mid,x[1]});
        }
        if(next.empty())return;if(next.size()>65536)break;work.swap(next);
    }throw std::runtime_error("Lens separation could not be certified above 1e-10 mm");
}

void prepare_cylindrical(CylindricalData& c){
    if(!std::isfinite(c.half_x)||!std::isfinite(c.half_y)||!std::isfinite(c.thickness)||c.half_x<=0||c.half_y<=0||c.thickness<=0)throw std::runtime_error("Cylindrical lens half widths and thickness must be positive and finite");
    if(c.face<0||c.face>2||(c.face==0&&(c.side_axis<0||c.side_axis>1||(c.side_sign!=-1&&c.side_sign!=1))))throw std::runtime_error("Invalid cylindrical lens face");
    for(auto* shape:{&c.front,&c.back}){
        if(!std::isfinite(shape->radius)||!std::isfinite(shape->conic)||shape->count!=0)throw std::runtime_error("Cylindrical lens supports finite conics without polynomial terms");
        shape->aperture=c.half_y;prepare_sag(*shape);
        if(!std::isfinite(shape->c)||!std::isfinite(shape->b)||!std::isfinite(shape->zmin)||!std::isfinite(shape->zmax))throw std::runtime_error("Cylindrical surface sag is not finite");
    }
    certify_lens_separation(c.front,c.back,c.thickness,c.half_y);
}

static Hit finish(double t,Vec3 ng,Vec3 d){Hit h;if(!(t>HIT_EPS)||!std::isfinite(t))return h;h.t=t;h.hit=true;h.geometric_normal=ng;h.normal=dot(ng,d)>0?ng*-1:ng;return h;}
static Hit plane_hit_at(const Primitive& p,Vec3 o,Vec3 d,double t){
    Vec3 v=o+d*t;
    bool in=true;
    switch(p.aperture_kind){
        case ApertureKind::Infinite:break;
        case ApertureKind::Circle:in=v.x*v.x+v.y*v.y<=p.aperture*p.aperture;break;
        case ApertureKind::Rectangle:in=std::abs(v.x)<=p.width/2&&std::abs(v.y)<=p.height/2;break;
        case ApertureKind::Ellipse:in=(v.x/(p.width/2))*(v.x/(p.width/2))+(v.y/(p.height/2))*(v.y/(p.height/2))<=1;break;
    }
    return in?finish(t,{0,0,1},d):Hit{};
}
static Hit plane_hit(const Primitive& p,Vec3 o,Vec3 d){
    if(!(std::abs(d.z)>1e-12))return {};double t=-o.z/d.z;if(!(t>HIT_EPS))return {};return plane_hit_at(p,o,d,t);
}
static Hit sphere_hit(const Primitive& p,Vec3 o,Vec3 d){
    double b=2*((o.x*d.x+o.y*d.y)+o.z*d.z),c=(o.x*o.x+o.y*o.y)+o.z*o.z-p.radius*p.radius;
    double disc=b*b-4*c;if(disc<0)return {};double sq=std::sqrt(std::max(disc,1e-12));
    double t1=(-b-sq)/2,t2=(-b+sq)/2,t=t1>HIT_EPS?t1:t2>HIT_EPS?t2:INF;if(!std::isfinite(t))return {};
    Vec3 v=o+d*t;if(std::isfinite(p.aperture)&&std::sqrt(v.x*v.x+v.y*v.y)>p.aperture)return {};
    // Headless, December 2026 bug hunt (divergence from v48): the normal was v/radius, which is
    // not a unit vector once v is off the surface by rounding. A reflection then changes the
    // length of the direction, the quadratic above (which takes a unit direction) puts the next
    // hit further off, and the error grows by 1+16cos^4(incidence) per internal reflection:
    // about 1e-8 mm after ten bounces in a ball lens. The unit vector through v stops the growth.
    return finish(t,(v/norm(v))*-1,d);
}
static Hit conic_hit(const Sag& s,Vec3 o,Vec3 d){
    double c=s.c,kp=1+s.conic;
    double a=c*((d.x*d.x+d.y*d.y)+kp*(d.z*d.z));
    double b=2*(c*((o.x*d.x+o.y*d.y)+kp*o.z*d.z)-d.z);
    double c0=c*((o.x*o.x+o.y*o.y)+kp*(o.z*o.z))-2*o.z;
    double disc=b*b-4*a*c0;if(disc<0)return {};double sd=std::sqrt(std::max(disc,1e-12));
    double q=-.5*(b+(b>=0?1:-1)*sd);bool aok=std::abs(a)>1e-30,qok=std::abs(q)>1e-30;
    double t1=q/(aok?a:1),t2=c0/(qok?q:1);
    auto valid=[&](double t,bool ok){Vec3 v=o+d*t;return ok&&std::isfinite(t)&&t>HIT_EPS&&v.x*v.x+v.y*v.y<=s.aperture*s.aperture&&1-(1+s.conic)*s.c*v.z>=0;};
    bool v1=valid(t1,aok),v2=valid(t2,qok);if(!v1&&!v2)return {};double t=v1&&(!v2||t1<=t2)?t1:t2;Vec3 v=o+d*t;
    double root=std::sqrt(std::max(1-(1+s.conic)*(s.c*s.c)*(v.x*v.x+v.y*v.y),1e-12));
    Vec3 ng{-s.c*v.x/root,-s.c*v.y/root,1};ng=ng/(norm(ng)+1e-30);return finish(t,ng,d);
}
static Hit even_hit(const Sag& s,Vec3 o,Vec3 d){
    if(s.eval_count==0)return conic_hit(s,o,d);
    double aa=d.x*d.x+d.y*d.y,bb=2*(o.x*d.x+o.y*d.y),cc=o.x*o.x+o.y*o.y-s.aperture*s.aperture;
    double disc=bb*bb-4*aa*cc;bool radial=aa>1e-28;if(radial?disc<0:cc>0)return {};
    double den=radial?2*aa:1,root=std::sqrt(std::max(disc,0.));double L=radial?(-bb-root)/den:-INF,H=radial?(-bb+root)/den:INF;
    bool axial=std::abs(d.z)>1e-15;if(axial){double z1=(s.zmin-o.z)/d.z,z2=(s.zmax-o.z)/d.z;L=std::max(L,std::min(z1,z2));H=std::min(H,std::max(z1,z2));}else if(o.z<s.zmin||o.z>s.zmax)return {};
    L=std::max(L,HIT_EPS);if(H<L||!std::isfinite(L)||!std::isfinite(H))return {};
    auto value=[&](double t,bool gradient){Vec3 p=o+d*t;double q=std::min(p.x*p.x+p.y*p.y,s.aperture*s.aperture);return s.convex_sign*(gradient?2*gradient_q(s,q)*(p.x*d.x+p.y*d.y)-d.z:sag_q(s,q)-p.z);};
    double dl=value(L,true),dh=value(H,true),ml=L,mh=H;
    if(dl<0&&dh>0)for(int i=0;i<48;++i){double mid=(ml+mh)/2;if(value(mid,true)<0)ml=mid;else mh=mid;}
    double minimum=dl>=0?L:dh<=0?H:(ml+mh)/2,fl=value(L,false),fm=value(minimum,false),fh=value(H,false);
    bool left=fl>=0&&fm<=0,right=fh>=0&&fm<=0&&!left,tangent=std::abs(fm)<1e-13&&!left&&!right;
    if(!left&&!right&&!tangent)return {};double bl=left?L:minimum,bh=left?minimum:H;
    for(int i=0;i<52;++i){double mid=(bl+bh)/2,f=value(mid,false);bool go=left?f>0:f<0;if(go)bl=mid;else bh=mid;}
    double t=tangent?minimum:(bl+bh)/2;Vec3 p=o+d*t;double q=p.x*p.x+p.y*p.y;
    if(!(t>HIT_EPS)||q>s.aperture*s.aperture*(1+1e-12))return {};
    if(std::abs(sag_q(s,q)-p.z)>1e-9)throw std::runtime_error("Aspheric intersection did not meet 1e-9 mm residual tolerance");
    double deriv=2*gradient_q(s,q);Vec3 ng{-deriv*p.x,-deriv*p.y,1};ng=ng/norm(ng);return finish(t,ng,d);
}
static Hit frustum_hit(const Primitive& p,Vec3 o,Vec3 d){
    double h=p.z_back-p.z_front;if(std::abs(h)<1e-15)return {};double slope=(p.r_back-p.r_front)/h;
    double rz=p.r_front+slope*(o.z-p.z_front),rv=slope*d.z,a=d.x*d.x+d.y*d.y-rv*rv,b=2*(o.x*d.x+o.y*d.y-rz*rv),c=o.x*o.x+o.y*o.y-rz*rz;
    double disc=b*b-4*a*c,sd=std::sqrt(std::max(disc,0.));bool small=std::abs(a)<1e-14;
    double lin=std::abs(b)>1e-14?-c/(b+1e-30):INF,inv=small?0:1/(2*a+1e-30),t1=(-b-sd)*inv,t2=(-b+sd)*inv;
    auto valid=[&](double t){double z=o.z+t*d.z;return disc>=0&&t>HIT_EPS&&z>=p.z_front-HIT_EPS&&z<=p.z_back+HIT_EPS;};
    double t=INF;if(valid(t2))t=t2;if(valid(t1))t=t1;if(small&&valid(lin))t=lin;if(!std::isfinite(t))return {};
    Vec3 v=o+d*t;double rh=p.r_front+slope*(v.z-p.z_front);Vec3 ng{v.x,v.y,-rh*slope};ng=ng/std::sqrt(dot(ng,ng)+1e-30);return finish(t,ng,d);
}
static Hit polygon_hit(const Primitive& p,Vec3 o,Vec3 d){
    Hit best;
    for(const auto& tri:p.triangles){Vec3 e1=tri.b-tri.a,e2=tri.c-tri.a;double den=dot(d,tri.outward);if(!(std::abs(den)>1e-14))continue;
        double t=dot(tri.a-o,tri.outward)/den;if(!(t>HIT_EPS)||!(t<best.t))continue;Vec3 rel=o+d*t-tri.a;
        double aa=dot(e1,e1),ab=dot(e1,e2),bb=dot(e2,e2),det=aa*bb-ab*ab;
        double re1=dot(rel,e1),re2=dot(rel,e2),u=(bb*re1-ab*re2)/det,v=(aa*re2-ab*re1)/det;
        if(u>=-1e-12&&v>=-1e-12&&u+v<=1+1e-12)best=finish(t,tri.outward*-1,d);
    }return best;
}
static Hit grin_hit(const Primitive& p,Vec3 o,Vec3 d){
    Hit best;const double radius=p.radius,length=p.z_back,tx=p.grin_tx,ty=p.grin_ty;
    auto accept=[&](double t){
        if(!(t>HIT_EPS)||!std::isfinite(t)||t>=best.t)return;
        Vec3 q=o+d*t;if(q.x*q.x+q.y*q.y>radius*radius*(1+1e-12)||q.z<tx*q.x+ty*q.y-1e-10||q.z>length+1e-10)return;
        Vec3 inward=p.grin_face==1?Vec3{-tx,-ty,1}:p.grin_face==2?Vec3{0,0,-1}:Vec3{-q.x,-q.y,0};
        inward=inward/norm(inward);best=finish(t,inward,d);
    };
    if(p.grin_face==1||p.grin_face==2){Vec3 n=p.grin_face==1?Vec3{-tx,-ty,1}:Vec3{0,0,-1};n=n/norm(n);double den=dot(d,n);if(den!=0)accept(dot(Vec3{0,0,p.grin_face==1?0:length}-o,n)/den);}
    else if(p.grin_face==0){double aa=d.x*d.x+d.y*d.y,bb=2*(o.x*d.x+o.y*d.y),cc=o.x*o.x+o.y*o.y-radius*radius,disc=bb*bb-4*aa*cc;if(aa>0&&disc>=0){double root=std::sqrt(disc);accept((-bb-root)/(2*aa));accept((-bb+root)/(2*aa));}}
    else throw std::runtime_error("Invalid GRIN face");return best;
}
static Hit cylindrical_hit(const Primitive& p,Vec3 o,Vec3 d){
    if(!p.cylindrical)throw std::runtime_error("Missing cylindrical lens geometry");
    for(int axis=0;axis<3;axis++)if(!std::isfinite(o[axis])||!std::isfinite(d[axis]))throw std::runtime_error("Cylindrical intersections require finite rays");
    const auto& lens=*p.cylindrical;const Sag& shape=lens.face==1?lens.front:lens.back;
    const double vertex=lens.face==2?lens.thickness:0.;Hit best;
    auto accept=[&](double t){
        if(!(t>HIT_EPS)||!std::isfinite(t)||t>=best.t)return;
        // Headless, December 2026 bug hunt (divergence from v48): a side-face hit lies in its
        // plane by construction; o+d*t lands one rounding step outside that bound for a few
        // percent of the rays and the hit was discarded. Only the other coordinate limits it.
        const bool side_x=lens.face==0&&lens.side_axis==0,side_y=lens.face==0&&lens.side_axis==1;
        Vec3 v=o+d*t;if((!side_x&&std::abs(v.x)>lens.half_x)||(!side_y&&std::abs(v.y)>lens.half_y))return;
        double q=v.y*v.y;Vec3 inward;
        if(lens.face==0){
            if(v.z<sag_q(lens.front,q)-1e-10||v.z>lens.thickness+sag_q(lens.back,q)+1e-10)return;
            inward[lens.side_axis]=-lens.side_sign;
        }else{
            if(!(1-(1+shape.conic)*shape.c*(v.z-vertex)>=0))return;
            if(std::abs(v.z-vertex-sag_q(shape,q))>1e-9)throw std::runtime_error("Cylindrical intersection did not meet 1e-9 mm surface-residual tolerance");
            double slope=shape.c*v.y/std::sqrt(1-shape.b*q);inward={0,-slope,1};if(lens.face==2)inward=inward*-1.;inward=inward/norm(inward);
        }
        best=finish(t,inward,d);
    };
    if(lens.face==0){
        int axis=lens.side_axis;double bound=lens.side_sign*(axis==0?lens.half_x:lens.half_y);if(d[axis]!=0)accept((bound-o[axis])/d[axis]);
    }else if(shape.c==0){if(d.z!=0)accept(-(o.z-vertex)/d.z);}
    else{
        double c=shape.c,kp=1+shape.conic,oy=o.y,oz=o.z-vertex,dy=d.y,dz=d.z;
        double a=c*(dy*dy+kp*dz*dz),b=2*(c*(oy*dy+kp*oz*dz)-dz),cc=c*(oy*oy+kp*oz*oz)-2*oz;
        if(!std::isfinite(a)||!std::isfinite(b)||!std::isfinite(cc))throw std::runtime_error("Cylindrical quadratic overflowed");
        double scale=std::max({std::abs(a),std::abs(b),std::abs(cc)});if(scale==0)scale=1;a/=scale;b/=scale;cc/=scale;
        double discriminant=b*b-4*a*cc;
        if(a!=0&&discriminant>=0){double q=-.5*(b+std::copysign(std::sqrt(discriminant),b));accept(q/a);if(q!=0)accept(cc/q);}
        if(a==0&&b!=0)accept(-cc/b);
    }
    return best;
}
Hit intersect_local(const Primitive& p,Vec3 o,Vec3 d){
    switch(p.kind){case GeometryKind::Cylindrical:return cylindrical_hit(p,o,d);case GeometryKind::Grin9:return grin_hit(p,o,d);case GeometryKind::Plane:return plane_hit(p,o,d);case GeometryKind::Sphere:return sphere_hit(p,o,d);case GeometryKind::Conic:return conic_hit(p.sag,o,d);case GeometryKind::EvenPolynomial:return even_hit(p.sag,o,d);case GeometryKind::Frustum:return frustum_hit(p,o,d);case GeometryKind::Polygon:return polygon_hit(p,o,d);}throw std::runtime_error("Unknown primitive kind");
}
static Hit plane_world_limited(const Primitive& p,const Ray& ray,double limit,double offset){
    if(!ray.alive)return {};
    const Vec3 d=ray.direction;const double dz=(d.x*p.R(0,2)+d.y*p.R(1,2))+d.z*p.R(2,2);
    if(!(std::abs(dz)>1e-12))return {};
    const Vec3 v=ray.origin-p.origin;const double oz=(v.x*p.R(0,2)+v.y*p.R(1,2))+v.z*p.R(2,2);
    const double t=-oz/dz;if(!(t>HIT_EPS)||!std::isfinite(t)||t+offset>limit)return {};
    Vec3 o{(v.x*p.R(0,0)+v.y*p.R(1,0))+v.z*p.R(2,0),(v.x*p.R(0,1)+v.y*p.R(1,1))+v.z*p.R(2,1),oz};
    Vec3 local_d{(d.x*p.R(0,0)+d.y*p.R(1,0))+d.z*p.R(2,0),(d.x*p.R(0,1)+d.y*p.R(1,1))+d.z*p.R(2,1),dz};
    Hit h=plane_hit_at(p,o,local_d,t);
    if(h.hit){h.normal=to_world(h.normal,p.R);h.geometric_normal=to_world(h.geometric_normal,p.R);h.primitive=p.id;h.object=p.volume;}return h;
}
Hit intersect(const Primitive& p,const Ray& ray){
    if(p.kind==GeometryKind::Plane)return plane_world_limited(p,ray,INF,0);
    if(!ray.alive)return {};Hit h=intersect_local(p,to_local(ray.origin-p.origin,p.R),to_local(ray.direction,p.R));
    if(h.hit){h.normal=to_world(h.normal,p.R);h.geometric_normal=to_world(h.geometric_normal,p.R);h.primitive=p.id;h.object=p.volume;}return h;
}
Hit intersect_limited(const Primitive& p,const Ray& ray,double absolute_limit,double offset){
    return p.kind==GeometryKind::Plane?plane_world_limited(p,ray,absolute_limit,offset):intersect(p,ray);
}
bool contains(const Solid& s,Vec3 world){
    if(s.bounds.valid)for(int j=0;j<3;++j)if(world[j]<s.bounds.low[j]||world[j]>s.bounds.high[j])return false;
    Vec3 p=to_local(world-s.origin,s.R);double q=p.x*p.x+p.y*p.y;
    switch(s.kind){
        case SolidKind::Grin9:return q<s.radius*s.radius&&p.z>s.grin_tx*p.x+s.grin_ty*p.y&&p.z<s.height;
        case SolidKind::Sphere:return q+p.z*p.z<s.radius*s.radius;
        case SolidKind::Cylinder:{double r=s.r0+(s.r1-s.r0)*p.z/s.height;return p.z>0&&p.z<s.height&&q<r*r;}
        case SolidKind::Box:return std::abs(p.x)<s.half_x&&std::abs(p.y)<s.half_y&&p.z>0&&p.z<s.height;
        case SolidKind::Cylindrical:return std::abs(p.x)<s.half_x&&std::abs(p.y)<s.half_y&&p.z>sag_q(s.front,p.y*p.y)&&p.z<s.thickness+sag_q(s.back,p.y*p.y);
        case SolidKind::Lens:return q<s.radius*s.radius&&p.z>sag_q(s.front,q)&&p.z<s.thickness+sag_q(s.back,q);
        case SolidKind::Polygon:for(const auto& f:s.planes)if(!(dot(p-f.point,f.outward)<0))return false;return true;
    }throw std::runtime_error("Unknown solid kind");
}
int owner(const std::vector<Solid>& solids,Vec3 p){int result=0;for(const auto& s:solids)if(s.id>result&&contains(s,p))result=s.id;return result;}
static Hit intersect_scene_impl(const std::vector<Primitive>& primitives,const std::vector<Solid>& solids,const Ray& ray,bool nearest_only){
    Hit best;if(!ray.alive)return best;int priority=-1;std::array<std::int8_t,64> reachable;reachable.fill(-1);std::array<double,64> enters;SlabRay slab(ray);
    for(const auto& p:primitives){
        if(p.solid_slot>=0&&std::size_t(p.solid_slot)<solids.size()){
            int slot=p.solid_slot;bool reach;double entry;
            if(slot<64){if(reachable[slot]<0)reachable[slot]=bounds_interval(solids[slot].bounds,ray,slab,enters[slot])?1:0;reach=reachable[slot]!=0;entry=enters[slot];}else reach=bounds_interval(solids[slot].bounds,ray,slab,entry);
            if(!reach||(nearest_only&&entry>outward(best.t+1e-10,true)))continue;
        }
        if(p.volume<0){Hit h=intersect(p,ray);if(h.hit&&h.t<best.t)best=h;continue;}
        double offset=0;Hit current;bool finished=false;
        for(int step=0;step<64;++step){Ray shifted{ray.origin+ray.direction*offset,ray.direction,true};Hit h=intersect(p,shifted);if(!h.hit){finished=true;break;}
            double absolute=h.t+offset;
            if(nearest_only&&absolute>outward(best.t+1e-10,true)){finished=true;break;}
            Vec3 P=ray.origin+ray.direction*absolute;constexpr double eps=1e-7;
            int a=owner(solids,P-ray.direction*eps),b=owner(solids,P+ray.direction*eps),a2=owner(solids,P-ray.direction*(eps/8)),b2=owner(solids,P+ray.direction*(eps/8));
            auto resolved=resolve_boundary_media(solids,p,P,ray.direction,h.geometric_normal,{a,b,a2,b2},[&](const auto& points){std::array<int,4> result{};for(int k=0;k<4;k++)result[k]=owner(solids,points[k]);return result;});a=resolved[0];b=resolved[1];
            if(a!=b&&(a==p.volume||b==p.volume)){h.t=absolute;h.before=a;h.after=b;current=h;finished=true;break;}
            offset=absolute+1e-8;
        }
        if(!finished)throw std::runtime_error("Too many hidden boundary crossings resolving nested solids");
        bool tie=std::abs(current.t-best.t)<=1e-10;
        if(current.hit&&(current.t<best.t-1e-10||(tie&&p.volume>priority))){best=current;priority=p.volume;}
    }return best;
}
Hit intersect_scene(const std::vector<Primitive>& primitives,const std::vector<Solid>& solids,const Ray& ray){return intersect_scene_impl(primitives,solids,ray,false);}
Hit intersect_scene_nearest(const std::vector<Primitive>& primitives,const std::vector<Solid>& solids,const Ray& ray){return intersect_scene_impl(primitives,solids,ray,true);}
}
