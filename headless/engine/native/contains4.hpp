#pragma once
#include "geometry.hpp"
#include <cmath>
#include <algorithm>
#include <stdexcept>
namespace optical {
// Four independent scalar lanes. Every used lane retains original operation
// order; dispatch and coefficients are shared, not its physical calculation.
inline std::array<double,4> sag4(const Sag& s,const std::array<double,4>& q){
    std::array<double,4> v{},poly{};
    if(s.c==0&&s.eval_count==0){for(int j=0;j<4;++j)v[j]=q[j]*0.;return v;}
    for(int j=0;j<4;++j)v[j]=s.c*q[j]/(1+std::sqrt(std::max(1-s.b*q[j],0.)));
    for(int i=s.eval_count-1;i>=0;--i)for(int j=0;j<4;++j)poly[j]=poly[j]*q[j]+s.coeff[i];
    for(int j=0;j<4;++j)v[j]+=q[j]*poly[j];return v;
}
inline unsigned contains4_mask(const Solid& s,const std::array<Vec3,4>& points,unsigned active=15){
    if(!active)return 0;
    if(s.bounds.valid)for(int j=0;j<4;++j)if((active>>j)&1){const auto p=points[j];if(p.x<s.bounds.low.x||p.x>s.bounds.high.x||p.y<s.bounds.low.y||p.y>s.bounds.high.y||p.z<s.bounds.low.z||p.z>s.bounds.high.z)active&=~(1u<<j);}
    if(!active)return 0;
    std::array<double,4> dx{},dy{},dz{},x{},y{},z{},q{};
    for(int j=0;j<4;++j){dx[j]=points[j].x-s.origin.x;dy[j]=points[j].y-s.origin.y;dz[j]=points[j].z-s.origin.z;}
    for(int j=0;j<4;++j)x[j]=(dx[j]*s.R(0,0)+dy[j]*s.R(1,0))+dz[j]*s.R(2,0);
    for(int j=0;j<4;++j)y[j]=(dx[j]*s.R(0,1)+dy[j]*s.R(1,1))+dz[j]*s.R(2,1);
    for(int j=0;j<4;++j)z[j]=(dx[j]*s.R(0,2)+dy[j]*s.R(1,2))+dz[j]*s.R(2,2);
    unsigned result=0;
    switch(s.kind){
        case SolidKind::Grin9:for(int j=0;j<4;++j)if(x[j]*x[j]+y[j]*y[j]<s.radius*s.radius&&z[j]>s.grin_tx*x[j]+s.grin_ty*y[j]&&z[j]<s.height)result|=1u<<j;break;
        case SolidKind::Sphere:for(int j=0;j<4;++j)if((x[j]*x[j]+y[j]*y[j])+z[j]*z[j]<s.radius*s.radius)result|=1u<<j;break;
        case SolidKind::Cylinder:for(int j=0;j<4;++j){double r=s.r0+(s.r1-s.r0)*z[j]/s.height;if(z[j]>0&&z[j]<s.height&&x[j]*x[j]+y[j]*y[j]<r*r)result|=1u<<j;}break;
        case SolidKind::Box:for(int j=0;j<4;++j)if(std::abs(x[j])<s.half_x&&std::abs(y[j])<s.half_y&&z[j]>0&&z[j]<s.height)result|=1u<<j;break;
        case SolidKind::Cylindrical:{
            for(int j=0;j<4;++j){q[j]=y[j]*y[j];if(!(std::abs(x[j])<s.half_x&&std::abs(y[j])<s.half_y)){active&=~(1u<<j);q[j]=0;}}
            if(!active)return 0;auto f=sag4(s.front,q),b=sag4(s.back,q);
            for(int j=0;j<4;++j)if(z[j]>f[j]&&z[j]<s.thickness+b[j])result|=1u<<j;break;
        }
        case SolidKind::Lens:{
            for(int j=0;j<4;++j){q[j]=x[j]*x[j]+y[j]*y[j];if(!(q[j]<s.radius*s.radius)){active&=~(1u<<j);q[j]=0;}}
            if(!active)return 0;auto f=sag4(s.front,q),b=sag4(s.back,q);
            for(int j=0;j<4;++j)if(z[j]>f[j]&&z[j]<s.thickness+b[j])result|=1u<<j;break;
        }
        case SolidKind::Polygon:{result=active;for(const auto& f:s.planes){unsigned inside=0;for(int j=0;j<4;++j)if(((x[j]-f.point.x)*f.outward.x+(y[j]-f.point.y)*f.outward.y)+(z[j]-f.point.z)*f.outward.z<0)inside|=1u<<j;result&=inside;if(!result)break;}break;}
        default:throw std::runtime_error("Unknown solid kind");
    }return result&active;
}
}
