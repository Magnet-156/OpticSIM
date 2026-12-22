#pragma once
#include "physics.hpp"
namespace optical_native {
// Algebra and floating operation order of stack(...,count=0,mirror=true).
// Reuse q0/qs across s/p and omit transmission values that are always discarded.
inline Error bulk_mirror(double n0,Z ns,double wl,double ci,Amplitudes& out){
 if(!std::isfinite(n0+wl+ci)||n0<=0||wl<=0||ci<=0||ci>1||!finite(ns)||ns.real()<=0||ns.imag()<0)return Error::InvalidInput;
 const double beta2=n0*n0*(1-ci*ci);const Z ni=n0,nj=ns;
 auto q=[&](Z n){Z v=complex_sqrt(n*n-beta2);return v.imag()<0||(v.imag()==0&&v.real()<0)?-v:v;};
 const Z qi=q(ni),qj=q(nj);
 out.rs=(qi-qj)/(qi+qj);
 const Z den=nj*nj*qi+ni*ni*qj;
 out.rp=(nj*nj*qi-ni*ni*qj)/den;
 out.ts=out.tp=0.;return passive(out);
}
}
