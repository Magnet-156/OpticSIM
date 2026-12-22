#pragma once
#include "geometry.hpp"
#include <algorithm>
#include <cmath>
#include <stdexcept>
namespace optical {
// Keep the established probes for ordinary interfaces. Only a disagreement
// permits shorter probes, so a separate nearby boundary is not sampled as if
// it were the incident/transmitted medium of this candidate. No shape moves.
// Containment itself is strict and has no epsilon in this engine.
template<class Query>
std::array<int,4> resolve_boundary_media(const std::vector<Solid>& solids,const Primitive& primitive,Vec3 point,Vec3 direction,Vec3 normal,std::array<int,4> media,Query query){
 if(media[0]==media[2]&&media[1]==media[3])return media;
 const Solid* own=nullptr;double scale=1;
 for(int a=0;a<3;a++)scale=std::max({scale,std::abs(point[a]),std::abs(primitive.origin[a])});
 for(const auto& solid:solids){
  if(solid.id==primitive.volume)own=&solid;
  // Only solids able to contain the original probe cloud can affect its owner.
  bool nearby=true;for(int a=0;a<3;a++)if(solid.bounds.valid&&(point[a]+1e-7<solid.bounds.low[a]||point[a]-1e-7>solid.bounds.high[a]))nearby=false;
  if(nearby)for(int a=0;a<3;a++)scale=std::max({scale,std::abs(solid.origin[a]),std::abs(point[a]-solid.origin[a])});
 }
 const double incidence=std::abs(dot(direction,normal));
 // HIT_EPS is also the largest accepted analytic surface residual here.
 // Stay above two root-error envelopes, plus conservative transform roundoff;
 // near-tangent candidates must not turn a same-side plateau into a crossing.
 const double uncertainty=std::max(HIT_EPS,64*std::numeric_limits<double>::epsilon()*scale);
 const double floor=2*uncertainty/incidence;
 if(own&&incidence>0&&std::isfinite(floor))for(double outer=5e-8;outer/8>floor;outer*=.5){
  const double inner=outer/8;std::array<Vec3,4> points{point-direction*outer,point+direction*outer,point-direction*inner,point+direction*inner};
  auto changed=[&](Vec3 p){return p.x!=point.x||p.y!=point.y||p.z!=point.z;};
  if(!std::all_of(points.begin(),points.end(),changed))break;
  auto next=query(points);
  if(next[0]!=next[2]||next[1]!=next[3])continue;
  const bool a=contains(*own,points[0]),b=contains(*own,points[1]);
  if(a!=b&&a==contains(*own,points[2])&&b==contains(*own,points[3]))return next;
  break;
 }
 throw std::runtime_error("Boundary media remain unresolved above the intersection and coordinate uncertainty floor");
}
}
