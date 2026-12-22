#pragma once
// Standalone terminal-receiver diagnostic. Include path: engine/native.
// Caller has already established a hit inside an actual circular collecting core.
// The terminal receiver absorbs full incident flux; these fields do not alter transport.
#include "polarization2.hpp"
#include <stdexcept>

namespace optical_fiber {
namespace p = optical_native;
struct EntrancePower {
    double incident=0, front_incident=0, na_eligible_incident=0;
    double accepted=0, not_accepted=0;
    // Diagnostic decomposition only; reflected power is NOT propagated.
    double facet_reflection=0, outside_na_transmission=0, back_incident=0;
};
inline void validate(p::Vec3 d,p::Vec3 outward,double nAmbient,double nCore,double na,double flux) {
    if(!std::isfinite(nAmbient+nCore+na+flux)||nAmbient<=0||nCore<=0||na<0||na>=nCore||flux<0
       ||std::abs(p::v_dot(d,d)-1)>1e-10||std::abs(p::v_dot(outward,outward)-1)>1e-10)
        throw std::invalid_argument("Fiber entrance requires unit directions, positive real indices, 0 <= NA < nCore, and nonnegative flux");
}
inline EntrancePower entrance_sp(p::Vec3 d,p::Vec3 outward,double nAmbient,double nCore,double na,double flux,double ss,double pp) {
    validate(d,outward,nAmbient,nCore,na,flux);
    if(!std::isfinite(ss+pp)||ss < -2e-12||pp < -2e-12||std::abs(ss+pp-1)>1e-10)
        throw std::invalid_argument("Fiber entrance requires normalized transverse coherency");
    EntrancePower result;result.incident=flux;result.not_accepted=flux;
    const double dn=p::v_dot(d,outward);
    if(dn>=0){result.back_incident=flux;return result;}
    const double ci=std::clamp(-dn,0.,1.);
    p::Amplitudes a;
    if(p::bare_amplitudes(nAmbient,nCore,ci,a)!=p::Error::Ok)
        throw std::runtime_error("Invalid bare fiber entrance Fresnel response");
    const double r=std::clamp(ss*p::abs2(a.rs)+pp*p::abs2(a.rp),0.,1.);
    const double t=std::clamp(ss*p::abs2(a.ts)+pp*p::abs2(a.tp),0.,1.);
    result.front_incident=flux;result.facet_reflection=flux*r;
    // Meridional NA-cone approximation; deliberately not a skew-mode solver.
    const auto transverse=p::v_cross(d,outward);
    const bool eligible=nAmbient*nAmbient*p::v_dot(transverse,transverse)<=na*na;
    if(eligible){result.na_eligible_incident=flux;result.accepted=flux*t;}
    else result.outside_na_transmission=flux*t;
    result.not_accepted=flux-result.accepted;
    return result;
}
inline EntrancePower entrance(p::Vec3 d,p::Vec3 outward,double nAmbient,double nCore,double na,double flux,const p::C3& C) {
    const auto b=p::transverse_basis(d,outward);
    return entrance_sp(d,outward,nAmbient,nCore,na,flux,p::project(b.s,C,b.s).real(),p::project(b.p,C,b.p).real());
}
inline EntrancePower entrance(p::Vec3 d,p::Vec3 outward,double nAmbient,double nCore,double na,double flux,const p::Coherency2& C) {
    const auto b=p::transverse_basis(d,outward);double ss,pp;p::Z sp;p::rotate2(C,b,ss,pp,sp);
    return entrance_sp(d,outward,nAmbient,nCore,na,flux,ss,pp);
}
enum class Launch { UniformRadiance, UniformSolidAngle };
// Power is specified outside the face, after any internal fiber/facet loss.
// Uniform core area: position=(a*sqrt(u0)*cos(2*pi*u1),a*sqrt(u0)*sin(2*pi*u1),0).
inline p::Vec3 cone(double u0,double u1,double na,double nAmbient,Launch law) {
    if(!std::isfinite(na+nAmbient+u0+u1)||na<0||nAmbient<=0||u0<0||u0>=1||u1<0||u1>=1)
        throw std::invalid_argument("Invalid fiber cone sample");
    const double sinMax=std::min(1.,na/nAmbient),cosMax=std::sqrt(std::max(0.,1-sinMax*sinMax));
    // Rationalized 1-cosMax and direct sin(theta) preserve tiny nonzero cones.
    const double delta=u0*sinMax*sinMax/(1+cosMax);
    const double sin2=law==Launch::UniformRadiance?u0*sinMax*sinMax:delta*(2-delta);
    const double c=law==Launch::UniformRadiance?std::sqrt(std::max(0.,1-sin2)):1-delta;
    const double s=std::sqrt(std::max(0.,sin2)),az=2*p::PI*u1;
    return {s*std::cos(az),s*std::sin(az),c};
}
}
