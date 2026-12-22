#pragma once
#include "physics.hpp"
namespace optical_native {
// Rank-two transverse coherency, expressed in an explicitly transported basis.
// Four real coherency values retain partial polarization and relative phase.
// The basis is carried explicitly; no small-angle or unpolarized approximation.
struct Coherency2 {Vec3 s,p;double ss=.5,pp=.5;Z sp{};};
inline Coherency2 project2(Vec3 direction,const C3& C){
    Basis b=transverse_basis(direction,{0,0,0});return {b.s,b.p,project(b.s,C,b.s).real(),project(b.p,C,b.p).real(),project(b.s,C,b.p)};
}
inline C3 expand2(const Coherency2& C){C3 out;for(int i=0;i<3;i++)for(int j=0;j<3;j++)out[3*i+j]=C.ss*(C.s[i]*C.s[j])+C.pp*(C.p[i]*C.p[j])+C.sp*(C.s[i]*C.p[j])+std::conj(C.sp)*(C.p[i]*C.s[j]);return out;}
inline void rotate2(const Coherency2& C,const Basis& basis,double& ss,double& pp,Z& sp){
    const double a=v_dot(basis.s,C.s),b=v_dot(basis.s,C.p),c=v_dot(basis.p,C.s),d=v_dot(basis.p,C.p);
    ss=(a*a)*C.ss+(b*b)*C.pp+(2*a*b)*C.sp.real();pp=(c*c)*C.ss+(d*d)*C.pp+(2*c*d)*C.sp.real();
    sp=(a*c)*C.ss+(b*d)*C.pp+(a*d)*C.sp+(b*c)*std::conj(C.sp);
}
inline Error transport2(Vec3 direction,Vec3 normal,double n1,double n2,Coherency2& C,const Amplitudes& amplitudes,double flux,double u,bool coated,Transport& out){
    const Basis basis=transverse_basis(direction,normal);double ss,pp;Z sp;rotate2(C,basis,ss,pp,sp);
    const double Rs=abs2(amplitudes.rs),Rp=abs2(amplitudes.rp),Ts=abs2(amplitudes.ts),Tp=abs2(amplitudes.tp);
    double pR=ss*Rs+pp*Rp,pT=ss*Ts+pp*Tp;if(!coated){pR=std::clamp(pR,0.,1.);pT=std::clamp(pT,0.,1.);}
    double survival=coated?pR+pT:1.;if(!std::isfinite(survival)||survival<0||survival>1+1e-10||!std::isfinite(flux)||flux<0||u<0||u>=1)return Error::NonPassive;
    survival=std::clamp(survival,0.,1.);const bool reflected=u<(survival>0?pR/survival:0);const double selected=reflected?pR:pT;
    const double dn=v_dot(direction,normal),ci=std::clamp(std::abs(dn),0.,1.),eta=n1/n2,sin2=eta*eta*(1-ci*ci);
    if(sin2>1&&Ts+Tp>1e-12)return Error::NoTransmissionUnderTir;
    if(reflected)out.direction=plus(direction,scale(normal,-2*dn));
    else {const Vec3 nf=scale(normal,dn<0?1.:-1.);Vec3 dt=plus(scale(direction,eta),scale(nf,eta*ci-std::sqrt(std::max(0.,1-sin2))));out.direction=scale(dt,1./std::max(v_norm(dt),1e-300));}
    out.alive=selected>1e-300;out.reflected=reflected;out.flux=flux*survival;out.surface_absorbed=coated?flux*(1-survival):0;out.pR=pR;out.pT=pT;
    C.s=basis.s;C.p=v_cross(basis.s,out.direction);
    if(out.alive){C.ss=ss*(reflected?Rs:Ts)/selected;C.pp=pp*(reflected?Rp:Tp)/selected;C.sp=sp*(reflected?amplitudes.rs:amplitudes.ts)*std::conj(reflected?amplitudes.rp:amplitudes.tp)/selected;}
    else {C.ss=0;C.pp=0;C.sp=0;}
    return Error::Ok;
}
inline void pec2(Vec3 direction,Vec3 normal,Coherency2& C,Vec3& out){out=plus(direction,scale(normal,-2*v_dot(direction,normal)));C.s=plus(C.s,scale(normal,-2*v_dot(C.s,normal)));C.p=plus(C.p,scale(normal,-2*v_dot(C.p,normal)));}
}
