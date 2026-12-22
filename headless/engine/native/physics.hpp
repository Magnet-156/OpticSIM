#pragma once
// Port of Optical Workbench polarization.py/coatings.py/coating_responses.py.
// Float64; exp(-i*w*t); indices n+i*k; power-normalized transmitted amplitudes.
// Compile WITHOUT fast-math and with -ffp-contract=off. No hot-path allocation.
#include "geometry.hpp"
#include <array>
#include <complex>
#include <vector>
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <limits>
namespace optical_native {
using Z=std::complex<double>;
using Vec3=optical::Vec3;
using C3=std::array<Z,9>;
constexpr double PI=3.141592653589793238462643383279502884;
enum class Error:int {Ok=0,InvalidInput,NonPassive,NoTransmissionUnderTir,MissingResponse,IndexMismatch,WavelengthMismatch,ReflectiveResponseUnsupported,InvalidCoherency};
// Plain-language reasons for error messages; the numeric codes stay as reported before.
inline const char* error_text(Error e){
    switch(e){
        case Error::Ok:return "no error";
        case Error::InvalidInput:return "invalid interface input (non-finite or out-of-range value)";
        case Error::NonPassive:return "non-passive response: reflectance plus transmittance exceed 1";
        case Error::NoTransmissionUnderTir:return "transmission requested under total internal reflection";
        case Error::MissingResponse:return "no sampled coating response for this wavelength, direction or angle";
        case Error::IndexMismatch:return "refractive indices differ from the coating calibration";
        case Error::WavelengthMismatch:return "wavelength differs from the coating calibration";
        case Error::ReflectiveResponseUnsupported:return "reflective sampled coating response is unsupported here";
        case Error::InvalidCoherency:return "polarization state became invalid";
    }
    return "unknown physics error";
}
inline bool finite(Z z){return std::isfinite(z.real())&&std::isfinite(z.imag());}
inline Z complex_sqrt(Z z){
 // libc++ sqrt(complex) uses polar coordinates and can create spurious real
 // ~1e-17 for a negative real argument; force the exact evanescent axis.
 if(z.imag()==0){if(z.real()<0)return Z(0,std::copysign(std::sqrt(-z.real()),z.imag()));return Z(std::sqrt(z.real()),std::copysign(0.,z.imag()));}
 return std::sqrt(z);
}
inline double abs2(Z z){
 // For an exact coordinate-axis complex value, hypot is exactly its nonzero
 // magnitude. Preserve the general complex path, including scaled hypot.
 if(z.imag()==0)return z.real()*z.real();
 if(z.real()==0)return z.imag()*z.imag();
 double a=std::abs(z);return a*a;
}
inline double v_dot(Vec3 a,Vec3 b){return a[0]*b[0]+a[1]*b[1]+a[2]*b[2];}
inline Vec3 v_cross(Vec3 a,Vec3 b){return {a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]};}
inline Vec3 scale(Vec3 v,double s){return {v[0]*s,v[1]*s,v[2]*s};}
inline Vec3 plus(Vec3 a,Vec3 b){return {a[0]+b[0],a[1]+b[1],a[2]+b[2]};}
inline double v_norm(Vec3 v){return std::sqrt(v_dot(v,v));}
inline C3 unpolarized(Vec3 d){C3 c;for(int i=0;i<3;i++)for(int j=0;j<3;j++)c[3*i+j]=((i==j?1.:0.)-d[i]*d[j])/2.;return c;}
struct Basis {Vec3 s,p;};
inline Basis transverse_basis(Vec3 d,Vec3 n){
 Vec3 s=v_cross(d,n);double len=v_norm(s);
 if(len<1e-13){int k=0;for(int j=1;j<3;j++)if(std::abs(d[j])<std::abs(d[k]))k=j;Vec3 a{};a[k]=1;s=v_cross(d,a);len=v_norm(s);}
 s=scale(s,1./len);return {s,v_cross(s,d)};
}
inline Z project(Vec3 a,const C3& c,Vec3 b){Z result=0;for(int i=0;i<3;i++)for(int j=0;j<3;j++)result+=a[i]*c[3*i+j]*b[j];return result;}
struct Amplitudes {Z rs{},rp{},ts{},tp{};};
inline Error passive_powers(double Rs,double Rp,double Ts,double Tp){
 if(!std::isfinite(Rs+Ts)||!std::isfinite(Rp+Tp)||Rs < -2e-12||Rp < -2e-12||Ts < -2e-12||Tp < -2e-12||1-Rs-Ts < -2e-11||1-Rp-Tp < -2e-11)return Error::NonPassive;
 return Error::Ok;
}
inline Error passive(const Amplitudes& a){
 for(Z v:{a.rs,a.rp,a.ts,a.tp})if(!finite(v))return Error::NonPassive;
 if(1-abs2(a.rs)-abs2(a.ts)<-2e-11||1-abs2(a.rp)-abs2(a.tp)<-2e-11)return Error::NonPassive;
 return Error::Ok;
}
inline Error bare_amplitudes(double n1,double n2,double ci,Amplitudes& a){
 if(!std::isfinite(n1+n2+ci)||n1<=0||n2<=0||ci<0||ci>1)return Error::InvalidInput;
 const double eta=n1/n2,sin2=eta*eta*std::max(0.,1-ci*ci);
 if(std::abs(n1-n2)<1e-14){a={0.,0.,1.,1.};return Error::Ok;}
 Z ct=complex_sqrt(Z(1-sin2,0));a.rs=(n1*ci-n2*ct)/(n1*ci+n2*ct);a.rp=(n2*ci-n1*ct)/(n2*ci+n1*ct);
 a.ts=sin2>1?0:std::sqrt(std::max(0.,1-abs2(a.rs)));a.tp=sin2>1?0:std::sqrt(std::max(0.,1-abs2(a.rp)));return passive(a);
}
struct Branch {Vec3 direction;C3 c;double power;};
struct Branches {Branch reflected,transmitted;bool tir;};
inline Error branches(Vec3 d,Vec3 n,double n1,double n2,const C3& C,const Amplitudes& a,Branches& result,bool bare=false){
 const double dn=v_dot(d,n),ci=std::clamp(std::abs(dn),0.,1.),eta=n1/n2,sin2=eta*eta*(1-ci*ci);
 Vec3 nf=scale(n,dn<0?1.:-1.);Vec3 dr=plus(d,scale(n,-2*dn));Vec3 dt=plus(scale(d,eta),scale(nf,eta*ci-std::sqrt(std::max(0.,1-sin2))));dt=scale(dt,1./std::max(v_norm(dt),1e-300));
 if(sin2>1&&(abs2(a.ts)+abs2(a.tp)>1e-12))return Error::NoTransmissionUnderTir;
 Basis b=transverse_basis(d,n);double Iss=project(b.s,C,b.s).real(),Ipp=project(b.p,C,b.p).real();Z Isp=project(b.s,C,b.p);
 auto branch=[&](Vec3 direction,Z as,Z ap){
  Vec3 po=v_cross(b.s,direction);double aa=Iss*abs2(as),bb=Ipp*abs2(ap);Z ab=Isp*as*std::conj(ap);Branch o;o.direction=direction;o.power=aa+bb;if(bare)o.power=std::clamp(o.power,0.,1.);
  for(int i=0;i<3;i++)for(int j=0;j<3;j++)o.c[3*i+j]=aa*(b.s[i]*b.s[j])+bb*(po[i]*po[j])+ab*(b.s[i]*po[j])+std::conj(ab)*(po[i]*b.s[j]);return o;
 };
 result={branch(dr,a.rs,a.rp),branch(dt,a.ts,a.tp),sin2>1};return Error::Ok;
}
struct Transport {Vec3 direction;C3 c;double flux,surface_absorbed,pR,pT;bool reflected,alive;};
// forced: -1 roulette; 0 transmission; 1 reflection. Caller advances geometry/media.
inline Error transport(const Branches& b,double flux,double u,Transport& out,bool coated=true,int forced=-1){
 double survival=coated?b.reflected.power+b.transmitted.power:1.;
 if(!std::isfinite(survival)||survival<0||survival>1+1e-10||!std::isfinite(flux)||flux<0||!std::isfinite(u)||u<0||u>=1||forced < -1||forced>1)return Error::NonPassive;
 survival=std::clamp(survival,0.,1.);double probability=survival>0?b.reflected.power/survival:0;
 bool reflect=forced<0?u<probability:forced==1;const Branch& chosen=reflect?b.reflected:b.transmitted;
 out.direction=chosen.direction;out.reflected=reflect;out.alive=chosen.power>1e-300;out.flux=flux*(forced<0?survival:chosen.power);out.surface_absorbed=coated?flux*(1-survival):0;out.pR=b.reflected.power;out.pT=b.transmitted.power;
 for(int i=0;i<9;i++)out.c[i]=out.alive?chosen.c[i]/chosen.power:Z(0);return Error::Ok;
}
inline void pec(Vec3 d,Vec3 n,const C3& C,Vec3& dout,C3& Cout){
 double H[9];for(int i=0;i<3;i++)for(int j=0;j<3;j++)H[3*i+j]=(i==j?1.:0.)-2*n[i]*n[j];dout=plus(d,scale(n,-2*v_dot(d,n)));
 for(int i=0;i<3;i++)for(int l=0;l<3;l++){Z v=0;for(int j=0;j<3;j++)for(int k=0;k<3;k++)v+=H[3*i+j]*C[3*j+k]*H[3*l+k];Cout[3*i+l]=v;}
}
inline Error attenuation(double flux,double k,double wavelength_um,double distance_mm,double& flux_after,double& absorbed){
 if(!std::isfinite(flux+k+wavelength_um+distance_mm)||flux<0||k<0||wavelength_um<=0||distance_mm<0)return Error::InvalidInput;
 if(k==0){flux_after=flux;absorbed=flux-flux_after;return Error::Ok;}
 double alpha=4.*PI*k/wavelength_um;flux_after=flux*std::exp(-alpha*distance_mm*1e3);absorbed=flux-flux_after;return Error::Ok;
}
inline uint64_t splitmix64(uint64_t z){z+=UINT64_C(0x9e3779b97f4a7c15);z=(z^(z>>30))*UINT64_C(0xbf58476d1ce4e5b9);z=(z^(z>>27))*UINT64_C(0x94d049bb133111eb);return z^(z>>31);}
inline uint32_t pcg32(uint64_t seed,uint64_t ray_id,uint64_t bounce,uint64_t slot,uint64_t offset=0){
 constexpr uint64_t M=UINT64_C(6364136223846793005);uint64_t inc=(splitmix64(ray_id*UINT64_C(0x9e3779b97f4a7c15)^(slot*UINT64_C(0xc2b2ae3d27d4eb4f)))<<1)|1;
 uint64_t state=(inc+splitmix64(seed))*M+inc,am=1,ap=0,cm=M,cp=inc,delta=bounce+offset;
 while(delta){if(delta&1){am*=cm;ap=ap*cm+cp;}cp=(cm+1)*cp;cm*=cm;delta>>=1;}
 state=am*state+ap;uint32_t x=uint32_t(((state>>18)^state)>>27),r=uint32_t(state>>59);return (x>>r)|(x<<((-r)&31));
}
inline double uniform(uint64_t seed,uint64_t ray_id,uint64_t bounce,uint64_t slot=5,uint64_t offset=0){return double(pcg32(seed,ray_id,bounce,slot,offset))/4294967296.;}
// Stack definition is compiled at an exact wavelength before tracing. Layer
// thickness is physical micrometers after primary-wavelength optical conversion.
struct Layer {Z index;double thickness_um;};
inline Error stack(double n0,Z ns,const Layer* layers,size_t count,double wl,double ci,bool mirror,bool reverse,Amplitudes& out){
 if(!std::isfinite(n0+wl+ci)||n0<=0||wl<=0||ci<=0||ci>1||!finite(ns)||ns.real()<=0||ns.imag()<0)return Error::InvalidInput;
 for(size_t i=0;i<count;i++)if(!finite(layers[i].index)||layers[i].index.real()<=0||layers[i].index.imag()<0||!std::isfinite(layers[i].thickness_um)||layers[i].thickness_um<0)return Error::InvalidInput;
 const double beta2=n0*n0*(1-ci*ci);
 auto index=[&](size_t j)->Z{if(j==0)return n0;if(j==count+1)return ns;return layers[(reverse&&!mirror)?count-j:j-1].index;};
 auto thick=[&](size_t j){return layers[(reverse&&!mirror)?count-1-j:j].thickness_um;};
 auto q=[&](Z n){Z v=complex_sqrt(n*n-beta2);return v.imag()<0||(v.imag()==0&&v.real()<0)?-v:v;};
 for(int pol=0;pol<2;pol++){
  auto interface=[&](size_t j,Z& r,Z& t){Z ni=index(j),nj=index(j+1),qi=q(ni),qj=q(nj),den;if(pol==0){den=qi+qj;r=(qi-qj)/den;t=2.*qi/den;}else{den=nj*nj*qi+ni*ni*qj;r=(nj*nj*qi-ni*ni*qj)/den;t=2.*ni*nj*qi/den;}};
  Z rr,tt;interface(count,rr,tt);
  for(size_t j=count;j-->0;){Z r,t;interface(j,r,t);Z e=std::exp(Z(0,2*PI)*q(index(j+1))*thick(j)/wl),den=1.+r*rr*e*e;tt=t*tt*e/den;rr=(r+rr*e*e)/den;}
  Z qlast=q(ns);double ratio=std::max(0.,(pol==0?qlast.real():(ns*std::conj(qlast/ns)).real())/(n0*ci));Z tp=mirror?Z(0):tt*std::sqrt(ratio);
  if(pol==0){out.rs=rr;out.ts=tp;}else{out.rp=rr;out.tp=tp;}
 }return passive(out);
}
using Values=std::array<double,6>; // Rs,Rp,Ts,Tp,phase(rp/rs),phase(tp/ts), radians.
struct Sample {double angle,cosine;Values value;};
enum class Coordinate:int {Angle=0,Cos=1,Q=2};
struct CubicInterval {double x;std::array<Values,4> c;}; // SciPy c[0..3] powers 3..0.
struct Section {double angle_lo,angle_hi;Coordinate coordinate;std::vector<CubicInterval> intervals;double x_max;};
struct ResponseProfile {double n1,n2,wavelength_um;bool reverse;std::vector<Sample> samples;std::vector<Section> sections;};
inline double coordinate(double angle,Coordinate kind,double n1,double n2){if(kind==Coordinate::Angle)return angle;double ci=std::cos(angle*(PI/180.));if(kind==Coordinate::Cos)return ci;return std::sqrt(std::abs(1-(n1/n2)*(n1/n2)*(1-ci*ci)));}
inline Error response_value(const ResponseProfile& p,double ci,bool interpolate,Values& value){
 if(!std::isfinite(ci)||ci<=0||ci>1||p.samples.empty())return Error::InvalidInput;
 double angle=std::acos(ci)*(180./PI);auto it=std::lower_bound(p.samples.begin(),p.samples.end(),ci,[](const Sample& s,double v){return s.cosine>v;});
 size_t hi=std::min(size_t(it-p.samples.begin()),p.samples.size()-1),lo=hi?hi-1:0;
 size_t nearest=std::abs(p.samples[lo].cosine-ci)<std::abs(p.samples[hi].cosine-ci)?lo:hi;
 if(std::abs(p.samples[nearest].cosine-ci)<=2e-14){value=p.samples[nearest].value;return Error::Ok;}
 if(interpolate)for(const auto& s:p.sections)if(angle>=s.angle_lo&&angle<=s.angle_hi){
  double x=coordinate(angle,s.coordinate,p.n1,p.n2);if(s.intervals.empty()||x<s.intervals.front().x||x>s.x_max)return Error::MissingResponse;
  auto at=std::upper_bound(s.intervals.begin(),s.intervals.end(),x,[](double v,const CubicInterval& q){return v<q.x;});size_t i=at==s.intervals.begin()?0:size_t(at-s.intervals.begin()-1);const auto& q=s.intervals[i];double dx=x-q.x;
  for(int j=0;j<6;j++)value[j]=((q.c[0][j]*dx+q.c[1][j])*dx+q.c[2][j])*dx+q.c[3][j];return Error::Ok;
 }
 return Error::MissingResponse;
}
inline Error response_amplitudes(const Values& v,Amplitudes& a){
 for(double x:v)if(!std::isfinite(x))return Error::InvalidInput;for(int j=0;j<4;j++)if(v[j]<-2e-12)return Error::NonPassive;
 a={std::sqrt(std::max(v[0],0.)),std::sqrt(std::max(v[1],0.))*std::exp(Z(0,v[4])),std::sqrt(std::max(v[2],0.)),std::sqrt(std::max(v[3],0.))*std::exp(Z(0,v[5]))};return passive_powers(std::max(v[0],0.),std::max(v[1],0.),std::max(v[2],0.),std::max(v[3],0.));
}
inline Error response(const ResponseProfile& p,double wl,double ci,double n1,double n2,bool reverse,bool interpolate,bool reflective,Amplitudes& a){
 if(reflective)return Error::ReflectiveResponseUnsupported;
 if(!std::isfinite(wl+ci+n1+n2)||ci<=0||ci>1)return Error::InvalidInput;
 if(reverse!=p.reverse||std::abs(wl-p.wavelength_um)>=1e-13)return Error::WavelengthMismatch;
 if(std::abs(n1-p.n1)>2e-12||std::abs(n2-p.n2)>2e-12)return Error::IndexMismatch;
 Values v;Error e=response_value(p,ci,interpolate,v);if(e!=Error::Ok)return e;e=response_amplitudes(v,a);if(e!=Error::Ok)return e;
 if((n1/n2)*(n1/n2)*(1-ci*ci)>=1&&std::max(v[2],0.)+std::max(v[3],0.)>2e-12)return Error::NoTransmissionUnderTir;return Error::Ok;
}

using TableValue=std::array<double,8>; // Rs Rp Ts Tp then four phases, degrees.
struct Table {std::vector<double> cosines,wavelengths;std::vector<TableValue> values;};
// Compile table cosines ASCENDING and reverse input angle rows correspondingly.
inline size_t interval(const std::vector<double>& grid,double x){auto it=std::upper_bound(grid.begin(),grid.end(),x);return std::min(it==grid.begin()?size_t(0):size_t(it-grid.begin()-1),grid.size()-2);}
inline Error table(const Table& t,double wl,double ci,double n0,double ns,bool mirror,Amplitudes& a){
 if(!std::isfinite(wl+ci+n0+ns)||wl<=0||ci<=0||ci>1||n0<=0||ns<=0||t.cosines.empty()||t.wavelengths.empty())return Error::InvalidInput;
 bool high=n0>ns&&!mirror;double sin2=(n0/ns)*(n0/ns)*(1-ci*ci);const bool tir=high&&sin2>=1;
 double lookup=high?std::sqrt(std::max(0.,1-sin2)):ci;
 auto at_wave=[&](size_t row){size_t nw=t.wavelengths.size();if(nw==1)return t.values[row*nw];size_t j=interval(t.wavelengths,wl);double f=std::clamp((wl-t.wavelengths[j])/(t.wavelengths[j+1]-t.wavelengths[j]),0.,1.);TableValue out;for(int k=0;k<8;k++)out[k]=t.values[row*nw+j][k]*(1-f)+t.values[row*nw+j+1][k]*f;return out;};
 TableValue v;if(t.cosines.size()==1)v=at_wave(0);else{size_t j=interval(t.cosines,lookup);double f=std::clamp((lookup-t.cosines[j])/(t.cosines[j+1]-t.cosines[j]),0.,1.);TableValue l=at_wave(j),h=at_wave(j+1);for(int k=0;k<8;k++)v[k]=l[k]*(1-f)+h[k]*f;}
 // Headless, December 2026 bug hunt (divergence from v48): beyond the critical angle the table
 // stopped the ray (NoTransmissionUnderTir). It now transmits nothing there and reflects what it
 // does not absorb, R+T of its largest-angle row (1 for a lossless table), with the phases of
 // the bare interface under total internal reflection (as bare_amplitudes; coatings.py, eval).
 if(tir){Z ct=complex_sqrt(Z(1-sin2,0));double Rs=std::min(1.,v[0]+v[2]),Rp=std::min(1.,v[1]+v[3]);a={std::sqrt(Rs)*((n0*ci-ns*ct)/(n0*ci+ns*ct)),std::sqrt(Rp)*((ns*ci-n0*ct)/(ns*ci+n0*ct)),0.,0.};return passive_powers(Rs,Rp,0.,0.);}
 Z z[4];for(int j=0;j<4;j++)z[j]=std::sqrt(v[j])*std::exp(Z(0,-v[j+4]*(PI/180.)));if(high){z[0]=-z[0];z[1]=-z[1];}if(mirror){z[2]=z[3]=0.;v[2]=v[3]=0.;}
 a={z[0],z[1],z[2],z[3]};return passive_powers(v[0],v[1],v[2],v[3]);
}
} // namespace optical_native
