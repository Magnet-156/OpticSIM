#pragma once
#include "geometry.hpp"
#include "dop853-tableau.hpp"
#include <cmath>
#include <array>
#include <vector>
#include <algorithm>
#include <stdexcept>
#include <limits>

namespace optical { namespace grin {
struct GrinModel {
    int object=0; std::array<double,5> coeff{};
    double radius=1,length=1,max_step=.1,tx=0,ty=0;
    Vec3 origin; Mat3 R;
};
struct Dispersion {double n0,A;};
inline Dispersion dispersion(const GrinModel& m,double wavelength) {
    if(!(wavelength>0)||!std::isfinite(wavelength))throw std::runtime_error("GRIN wavelength must be finite and positive");
    const double u=1/(wavelength*wavelength),n0=m.coeff[0]+m.coeff[1]*u,g=m.coeff[2]+m.coeff[3]*u+m.coeff[4]*u*u,A=g*g;
    if(!(n0>0)||!std::isfinite(n0)||!std::isfinite(A))throw std::runtime_error("GRIN dispersion is not finite/positive");
    return {n0,A};
}
inline void prepare(const GrinModel& m) {
    for(double v:m.coeff)if(!std::isfinite(v))throw std::runtime_error("GRIN coefficients must be finite");
    if(!(m.radius>0&&m.length>0&&m.max_step>0)||!std::isfinite(m.radius)||!std::isfinite(m.length)||!std::isfinite(m.max_step)||!std::isfinite(m.tx)||!std::isfinite(m.ty))throw std::runtime_error("Invalid GRIN rod dimensions");
    if(!(m.length>m.radius*std::hypot(m.tx,m.ty)+1e-9))throw std::runtime_error("GRIN front/rear planes cross within the aperture");
    for(int a=0;a<3;++a){if(!std::isfinite(m.origin[a]))throw std::runtime_error("Invalid GRIN origin");for(int b=0;b<3;++b){double v=0;for(int k=0;k<3;++k){if(!std::isfinite(m.R(k,a)))throw std::runtime_error("Invalid GRIN frame");v+=m.R(k,a)*m.R(k,b);}if(std::abs(v-(a==b?1.:0.))>1e-10)throw std::runtime_error("GRIN frame must be orthogonal");}}
    const double det=m.R(0,0)*(m.R(1,1)*m.R(2,2)-m.R(1,2)*m.R(2,1))-m.R(0,1)*(m.R(1,0)*m.R(2,2)-m.R(1,2)*m.R(2,0))+m.R(0,2)*(m.R(1,0)*m.R(2,1)-m.R(1,1)*m.R(2,0));
    if(std::abs(det-1)>1e-10)throw std::runtime_error("GRIN frame must be a proper rotation");
}
inline double local_index(const GrinModel& m,Vec3 world,double wl){auto n=dispersion(m,wl);Vec3 p=to_local(world-m.origin,m.R);double v=n.n0*(1-.5*n.A*(p.x*p.x+p.y*p.y));if(!(v>0)||!std::isfinite(v))throw std::runtime_error("GRIN local refractive index is invalid");return v;}

namespace detail {
constexpr int N=19;using State=std::array<double,N>;
constexpr double EPS=std::numeric_limits<double>::epsilon();
constexpr double ROOT_TOL=2e-13;
struct Polynomial {
    std::array<double,15> c{};int degree=0;
    void trim(){while(degree>0&&c[degree]==0)--degree;}
    double value(double x)const{double y=c[degree];for(int i=degree-1;i>=0;--i)y=y*x+c[i];return y;}
    double error(double x)const{double a=std::abs(c[degree]);for(int i=degree-1;i>=0;--i)a=a*std::abs(x)+std::abs(c[i]);return a*((2*degree+4)*EPS)+std::numeric_limits<double>::min()*(degree+1);}
    // Compensated Horner is a rare fallback when ordinary Horner's roundoff
    // interval is too wide near an isolated root. Power-of-two normalization
    // keeps Dekker splitting finite. No FMA or extended precision is required.
    std::array<double,2> precise(double x)const{
        double maximum=0;for(int i=0;i<=degree;++i)maximum=std::max(maximum,std::abs(c[i]));
        if(maximum==0)return {0,0};if(!std::isfinite(maximum)||!std::isfinite(x)||std::abs(x)>1)throw std::runtime_error("Invalid compensated GRIN polynomial domain");
        int exponent=0;std::frexp(maximum,&exponent);
        auto sum=[](double a,double b){double h=a+b,z=h-a;return std::array<double,2>{h,(a-(h-z))+(b-z)};};
        auto product=[](double a,double b){constexpr double split=134217729.;double h=a*b,ac=split*a,bc=split*b,ah=ac-(ac-a),bh=bc-(bc-b),al=a-ah,bl=b-bh;return std::array<double,2>{h,((ah*bh-h)+ah*bl+al*bh)+al*bl};};
        double h=std::scalbn(c[degree],-exponent),correction=0,magnitude=std::abs(h);
        for(int i=degree-1;i>=0;--i){double coefficient=std::scalbn(c[i],-exponent);auto a=product(h,x),b=sum(a[0],coefficient);correction=correction*x+(a[1]+b[1]);h=b[0];magnitude=magnitude*std::abs(x)+std::abs(coefficient);}
        auto result=sum(h,correction);
        // The compensated-Horner second-order error is bounded generously by
        // O(n^2 u^2) times absolute Horner, plus final rounding and subnormals.
        double error=128.*(degree+1)*(degree+1)*EPS*EPS*magnitude+4*EPS*std::abs(result[0])+std::numeric_limits<double>::min()*(8*degree+8);
        return {result[0],error}; // a common positive scale preserves signs
    }
    Polynomial derivative()const{Polynomial p;p.degree=std::max(0,degree-1);for(int i=1;i<=degree;++i)p.c[i-1]=i*c[i];p.trim();return p;}
    // Natural Horner interval with a deliberately conservative rounding envelope.
    // IEEE binary64 gradual underflow, no fastmath/FMA are required.
    std::array<double,2> range(double a,double b)const{
        double lo=c[degree],hi=lo,mag=std::abs(lo),x=std::max(std::abs(a),std::abs(b));
        for(int i=degree-1;i>=0;--i){double v0=lo*a,v1=lo*b,v2=hi*a,v3=hi*b;lo=std::min({v0,v1,v2,v3})+c[i];hi=std::max({v0,v1,v2,v3})+c[i];mag=mag*x+std::abs(c[i]);}
        double e=(8*degree+8)*EPS*mag+std::numeric_limits<double>::min()*(degree+1);return {std::nextafter(lo-e,-INF),std::nextafter(hi+e,INF)};
    }
};
struct Roots {std::array<double,15> x{};int size=0;void add(double u){if(size&&u-x[size-1]<=1e-9)throw std::runtime_error("Unresolved close GRIN polynomial roots");if(size>=15)throw std::runtime_error("Too many GRIN polynomial roots");x[size++]=u;}};
inline double refine(const Polynomial& p,const Polynomial& dp,double lo,double hi,double flo,double fhi,double slope_minimum=0){
    if(flo==0)return lo;if(fhi==0)return hi;
    if((flo>0)==(fhi>0))throw std::runtime_error("GRIN root is not bracketed");
    double scale=std::max(std::abs(flo),std::abs(fhi));
    double fraction=(std::abs(flo)/scale)/(std::abs(flo)/scale+std::abs(fhi)/scale);
    double x=lo+(hi-lo)*fraction;
    if(x<=lo||x>=hi)x=lo+(hi-lo)*.5;
    for(int iteration=0;iteration<80;++iteration){
        double f=p.value(x),e=p.error(x);const double d=dp.value(x);
        if(hi-lo<=ROOT_TOL||x==lo||x==hi)return lo+(hi-lo)*.5;
        if(slope_minimum>0&&(std::abs(f)+e)/slope_minimum+4*EPS*std::max(1.,std::abs(x))<=.5*ROOT_TOL)return x;
        // Certify a small root enclosure directly, rather than spending dozens
        // of bisections closing the far side of a bracket after Newton converges.
        if(std::abs(f)+e<=std::abs(d)*ROOT_TOL){
            const double half=.5*ROOT_TOL;
            const auto slope=dp.range(x-half,x+half);
            const double minimum=slope[0]>0?slope[0]:slope[1]<0?-slope[1]:0;
            if(minimum>0&&(std::abs(f)+e)/minimum+4*EPS*std::max(1.,std::abs(x))<=half)return x;
        }
        if(std::abs(f)<=e){
            const auto accurate=p.precise(x);int exponent=0;double maximum=0;for(int j=0;j<=p.degree;++j)maximum=std::max(maximum,std::abs(p.c[j]));std::frexp(maximum,&exponent);
            f=std::scalbn(accurate[0],exponent);e=std::nextafter(std::scalbn(accurate[1],exponent),INF);
            if(!std::isfinite(f)||!std::isfinite(e))throw std::runtime_error("Compensated GRIN root evaluation overflowed");
            if(slope_minimum>0&&(std::abs(f)+e)/slope_minimum+4*EPS*std::max(1.,std::abs(x))<=.5*ROOT_TOL)return x;
            const double half=.5*ROOT_TOL;const auto slope=dp.range(x-half,x+half);
            const double minimum=slope[0]>0?slope[0]:slope[1]<0?-slope[1]:0;
            if(minimum>0&&(std::abs(f)+e)/minimum+4*EPS*std::max(1.,std::abs(x))<=half)return x;
            if(std::abs(f)<=e)throw std::runtime_error("Ill-conditioned GRIN polynomial crossing cannot meet its root enclosure tolerance");
        }
        if((f>0)==(flo>0)){lo=x;flo=f;}else{hi=x;fhi=f;}
        double next=x-f/d;
        // Ordinary in-bracket Newton steps may approach an endpoint; rejecting
        // those by a fixed margin unnecessarily turns a converged root into a
        // long bisection. Every fourth step still guarantees bracket progress.
        if((iteration&3)==3||!std::isfinite(next)||next<=lo||next>=hi)next=lo+(hi-lo)*.5;
        x=next;
    }
    throw std::runtime_error("GRIN polynomial root refinement did not converge");
}
inline Roots roots(const Polynomial& p,double a,double b,bool endpoints=true,int depth=0){
    Roots out;if(depth>14)throw std::runtime_error("GRIN polynomial isolation depth exceeded");if(p.degree==0)return out;
    const auto bounds=p.range(a,b);if(bounds[0]>0||bounds[1]<0)return out;
    Polynomial dp=p.derivative();const auto slope=dp.range(a,b);Roots turns;
    if(!(slope[0]>0||slope[1]<0))turns=roots(dp,a,b,false,depth+1);
    std::array<double,17> partition{};int count=0;partition[count++]=a;for(int i=0;i<turns.size;++i)if(turns.x[i]>a+ROOT_TOL&&turns.x[i]<b-ROOT_TOL)partition[count++]=turns.x[i];partition[count++]=b;
    for(int j=0;j<count;++j){double x=partition[j],f=p.value(x),e=p.error(x);
        if(std::abs(f)<=e){
            if(j>0&&j<count-1)throw std::runtime_error("Stationary/tangent GRIN crossing is unresolved");
            if(endpoints){double d=dp.value(x);if(std::abs(d)<=dp.error(x))throw std::runtime_error("Stationary endpoint GRIN crossing is unresolved");out.add(x);}
        }
        if(j==count-1)break;
        double y=partition[j+1],g=p.value(y),eg=p.error(y);
        if(std::abs(f)>e&&std::abs(g)>eg&&(f>0)!=(g>0))out.add(refine(p,dp,x,y,f,g));
    }
    return out;
}
// Two independent roots of the same monotonic coordinate polynomial.
// Only the initial iteration is accelerated: both still require the original
// strict residual/slope enclosure. Any hard case uses the scalar evaluator.
inline bool refine_plane_pair(const Polynomial& p,const Polynomial& dp,double lo,double hi,double plane0,double plane1,double flo0,double fhi0,double flo1,double fhi1,double minimum,std::array<double,2>& roots_out){
    if(!(minimum>0)||p.degree>7)return false;
    using D2=double __attribute__((ext_vector_type(2)));
    auto absolute=[](D2 x){return D2{std::abs(x[0]),std::abs(x[1])};};
    const D2 c0={p.c[0]-plane0,p.c[0]-plane1};
    const double scale0=std::max(std::abs(flo0),std::abs(fhi0)),scale1=std::max(std::abs(flo1),std::abs(fhi1));
    D2 x={lo+(hi-lo)*(std::abs(flo0)/scale0)/(std::abs(flo0)/scale0+std::abs(fhi0)/scale0),lo+(hi-lo)*(std::abs(flo1)/scale1)/(std::abs(flo1)/scale1+std::abs(fhi1)/scale1)};
    bool done[2]={false,false};
    for(int iteration=0;iteration<4;++iteration){
        for(int lane=0;lane<2;++lane)if(!(x[lane]>lo&&x[lane]<hi))return false;
        D2 f={p.c[7],p.c[7]},magnitude={std::abs(p.c[7]),std::abs(p.c[7])},d={7*p.c[7],7*p.c[7]};const D2 ax=absolute(x);
        for(int j=6;j>=1;--j){f=f*x+p.c[j];magnitude=magnitude*ax+std::abs(p.c[j]);d=d*x+j*p.c[j];}
        f=f*x+c0;magnitude=magnitude*ax+absolute(c0);
        const D2 error=magnitude*(18*EPS)+8*std::numeric_limits<double>::min();
        const D2 radius=(absolute(f)+error)/minimum;
        for(int lane=0;lane<2;++lane){if(!std::isfinite(f[lane])||!std::isfinite(d[lane]))return false;
            if(radius[lane]+4*EPS*std::max(1.,std::abs(x[lane]))<=.5*ROOT_TOL)done[lane]=true;
        }
        if(done[0]&&done[1]){roots_out={x[0],x[1]};return true;}
        const D2 next=x-f/d;for(int lane=0;lane<2;++lane)if(!done[lane])x[lane]=next[lane];
    }
    return false;
}
template<class Callback> inline void crossings_polynomial(const Polynomial& p,double end,const double* planes,size_t count,bool born,Callback&& emit){
    if(!count||p.degree==0)return;
    auto dp=p.derivative();auto turns=roots(dp,0.,end,false);
    std::array<double,17> cut{};int nc=0;cut[nc++]=0.;
    for(int k=0;k<turns.size;++k)if(turns.x[k]>ROOT_TOL&&turns.x[k]<end-ROOT_TOL)cut[nc++]=turns.x[k];cut[nc++]=end;
    for(int k=0;k<nc-1;++k){double lo=cut[k],hi=cut[k+1],a=p.value(lo),b=p.value(hi),pad=p.error(lo)+p.error(hi)+8*EPS*std::max({1.,std::abs(a),std::abs(b)});if(a==b)continue;
        auto first=std::lower_bound(planes,planes+count,std::min(a,b)-pad),last=std::upper_bound(planes,planes+count,std::max(a,b)+pad);
        // This interval is shared by every plane root. Reuse its certified
        // derivative lower bound; a zero bound keeps the local fallback.
        const auto slope=dp.range(lo,hi);const double slope_minimum=slope[0]>0?slope[0]:slope[1]<0?-slope[1]:0;
        for(auto it=first;it<last;++it){
            if(slope_minimum>0&&it+1<last){
                Polynomial q0=p,q1=p;q0.c[0]-=*it;q1.c[0]-=*(it+1);
                const double a0=q0.value(lo),b0=q0.value(hi),a1=q1.value(lo),b1=q1.value(hi);
                const bool bracketed=std::abs(a0)>q0.error(lo)&&std::abs(b0)>q0.error(hi)&&std::abs(a1)>q1.error(lo)&&std::abs(b1)>q1.error(hi)&&(a0>0)!=(b0>0)&&(a1>0)!=(b1>0);
                std::array<double,2> pair;
                if(bracketed&&refine_plane_pair(p,dp,lo,hi,*it,*(it+1),a0,b0,a1,b1,slope_minimum,pair)){
                    for(int lane=0;lane<2;++lane){const double derivative=dp.value(pair[lane]);if(std::abs(derivative)<=dp.error(pair[lane]))throw std::runtime_error("Unresolved stationary GRIN beam crossing");emit(size_t(it-planes)+lane,pair[lane],derivative);}
                    ++it;continue;
                }
            }
            Polynomial q=p;q.c[0]-=*it;double flo=q.value(lo),fhi=q.value(hi),u;
            const bool start=std::abs(flo)<=q.error(lo),finish=std::abs(fhi)<=q.error(hi);
            if(start){if(k!=0)throw std::runtime_error("Beam plane touches a GRIN turning point");if(!born)continue;u=lo;}
            else if(finish){if(k!=nc-2)throw std::runtime_error("Beam plane touches a GRIN turning point");u=hi;}
            else{if((flo>0)==(fhi>0))continue;u=refine(q,dp,lo,hi,flo,fhi,slope_minimum);}
            double derivative=dp.value(u);if(std::abs(derivative)<=dp.error(u))throw std::runtime_error("Unresolved stationary GRIN beam crossing");
            emit(size_t(it-planes),u,derivative);
        }
    }
}
// Conservative whole-piece sidewall gate. It bounds the original dense
// coordinate polynomials, then allows for rounding in the degree14 square
// convolution used by the unchanged fallback. No near-wall boundary is skipped.
inline bool radial_interior(const Polynomial& x,const Polynomial& y,double radius){
    auto xr=x.range(0,1),yr=y.range(0,1);
    const double xmax=std::max(std::abs(xr[0]),std::abs(xr[1])),ymax=std::max(std::abs(yr[0]),std::abs(yr[1]));
    double ax=0,ay=0;for(int i=0;i<=x.degree;++i)ax+=std::abs(x.c[i]);for(int i=0;i<=y.degree;++i)ay+=std::abs(y.c[i]);
    const double r2=radius*radius,upper=xmax*xmax+ymax*ymax;
    const double error=256*EPS*(ax*ax+ay*ay+r2+upper)+1024*std::numeric_limits<double>::min();
    return std::isfinite(upper)&&std::isfinite(error)&&std::nextafter(upper+error,INF)<std::nextafter(r2,-INF);
}
template<int Count=N> inline void mix_stage(int stage,const State& y,double h,const std::array<State,16>& K,State& out){
 switch(stage){
 case 1:for(int j=0;j<Count;++j){double sum=0;sum+=tableau::A[1][0]*K[0][j];out[j]=y[j]+h*sum;}return;
 case 2:for(int j=0;j<Count;++j){double sum=0;sum+=tableau::A[2][0]*K[0][j];sum+=tableau::A[2][1]*K[1][j];out[j]=y[j]+h*sum;}return;
 case 3:for(int j=0;j<Count;++j){double sum=0;sum+=tableau::A[3][0]*K[0][j];sum+=tableau::A[3][2]*K[2][j];out[j]=y[j]+h*sum;}return;
 case 4:for(int j=0;j<Count;++j){double sum=0;sum+=tableau::A[4][0]*K[0][j];sum+=tableau::A[4][2]*K[2][j];sum+=tableau::A[4][3]*K[3][j];out[j]=y[j]+h*sum;}return;
 case 5:for(int j=0;j<Count;++j){double sum=0;sum+=tableau::A[5][0]*K[0][j];sum+=tableau::A[5][3]*K[3][j];sum+=tableau::A[5][4]*K[4][j];out[j]=y[j]+h*sum;}return;
 case 6:for(int j=0;j<Count;++j){double sum=0;sum+=tableau::A[6][0]*K[0][j];sum+=tableau::A[6][3]*K[3][j];sum+=tableau::A[6][4]*K[4][j];sum+=tableau::A[6][5]*K[5][j];out[j]=y[j]+h*sum;}return;
 case 7:for(int j=0;j<Count;++j){double sum=0;sum+=tableau::A[7][0]*K[0][j];sum+=tableau::A[7][3]*K[3][j];sum+=tableau::A[7][4]*K[4][j];sum+=tableau::A[7][5]*K[5][j];sum+=tableau::A[7][6]*K[6][j];out[j]=y[j]+h*sum;}return;
 case 8:for(int j=0;j<Count;++j){double sum=0;sum+=tableau::A[8][0]*K[0][j];sum+=tableau::A[8][3]*K[3][j];sum+=tableau::A[8][4]*K[4][j];sum+=tableau::A[8][5]*K[5][j];sum+=tableau::A[8][6]*K[6][j];sum+=tableau::A[8][7]*K[7][j];out[j]=y[j]+h*sum;}return;
 case 9:for(int j=0;j<Count;++j){double sum=0;sum+=tableau::A[9][0]*K[0][j];sum+=tableau::A[9][3]*K[3][j];sum+=tableau::A[9][4]*K[4][j];sum+=tableau::A[9][5]*K[5][j];sum+=tableau::A[9][6]*K[6][j];sum+=tableau::A[9][7]*K[7][j];sum+=tableau::A[9][8]*K[8][j];out[j]=y[j]+h*sum;}return;
 case 10:for(int j=0;j<Count;++j){double sum=0;sum+=tableau::A[10][0]*K[0][j];sum+=tableau::A[10][3]*K[3][j];sum+=tableau::A[10][4]*K[4][j];sum+=tableau::A[10][5]*K[5][j];sum+=tableau::A[10][6]*K[6][j];sum+=tableau::A[10][7]*K[7][j];sum+=tableau::A[10][8]*K[8][j];sum+=tableau::A[10][9]*K[9][j];out[j]=y[j]+h*sum;}return;
 case 11:for(int j=0;j<Count;++j){double sum=0;sum+=tableau::A[11][0]*K[0][j];sum+=tableau::A[11][3]*K[3][j];sum+=tableau::A[11][4]*K[4][j];sum+=tableau::A[11][5]*K[5][j];sum+=tableau::A[11][6]*K[6][j];sum+=tableau::A[11][7]*K[7][j];sum+=tableau::A[11][8]*K[8][j];sum+=tableau::A[11][9]*K[9][j];sum+=tableau::A[11][10]*K[10][j];out[j]=y[j]+h*sum;}return;
 case 13:for(int j=0;j<Count;++j){double sum=0;sum+=tableau::A[13][0]*K[0][j];sum+=tableau::A[13][6]*K[6][j];sum+=tableau::A[13][7]*K[7][j];sum+=tableau::A[13][8]*K[8][j];sum+=tableau::A[13][9]*K[9][j];sum+=tableau::A[13][10]*K[10][j];sum+=tableau::A[13][11]*K[11][j];sum+=tableau::A[13][12]*K[12][j];out[j]=y[j]+h*sum;}return;
 case 14:for(int j=0;j<Count;++j){double sum=0;sum+=tableau::A[14][0]*K[0][j];sum+=tableau::A[14][5]*K[5][j];sum+=tableau::A[14][6]*K[6][j];sum+=tableau::A[14][7]*K[7][j];sum+=tableau::A[14][10]*K[10][j];sum+=tableau::A[14][11]*K[11][j];sum+=tableau::A[14][12]*K[12][j];sum+=tableau::A[14][13]*K[13][j];out[j]=y[j]+h*sum;}return;
 case 15:for(int j=0;j<Count;++j){double sum=0;sum+=tableau::A[15][0]*K[0][j];sum+=tableau::A[15][5]*K[5][j];sum+=tableau::A[15][6]*K[6][j];sum+=tableau::A[15][7]*K[7][j];sum+=tableau::A[15][8]*K[8][j];sum+=tableau::A[15][12]*K[12][j];sum+=tableau::A[15][13]*K[13][j];sum+=tableau::A[15][14]*K[14][j];out[j]=y[j]+h*sum;}return;
 default:throw std::runtime_error("Invalid DOP853 stage");
 }}
template<int First,int Last,size_t Width> inline void dense_rows(double h,const std::array<State,16>& K,std::array<std::array<double,Width>,7>& F){
for(int j=First;j<Last;++j){double sum=0;sum+=tableau::D[0][0]*K[0][j];sum+=tableau::D[0][5]*K[5][j];sum+=tableau::D[0][6]*K[6][j];sum+=tableau::D[0][7]*K[7][j];sum+=tableau::D[0][8]*K[8][j];sum+=tableau::D[0][9]*K[9][j];sum+=tableau::D[0][10]*K[10][j];sum+=tableau::D[0][11]*K[11][j];sum+=tableau::D[0][12]*K[12][j];sum+=tableau::D[0][13]*K[13][j];sum+=tableau::D[0][14]*K[14][j];sum+=tableau::D[0][15]*K[15][j];F[3][j]=h*sum;}
for(int j=First;j<Last;++j){double sum=0;sum+=tableau::D[1][0]*K[0][j];sum+=tableau::D[1][5]*K[5][j];sum+=tableau::D[1][6]*K[6][j];sum+=tableau::D[1][7]*K[7][j];sum+=tableau::D[1][8]*K[8][j];sum+=tableau::D[1][9]*K[9][j];sum+=tableau::D[1][10]*K[10][j];sum+=tableau::D[1][11]*K[11][j];sum+=tableau::D[1][12]*K[12][j];sum+=tableau::D[1][13]*K[13][j];sum+=tableau::D[1][14]*K[14][j];sum+=tableau::D[1][15]*K[15][j];F[4][j]=h*sum;}
for(int j=First;j<Last;++j){double sum=0;sum+=tableau::D[2][0]*K[0][j];sum+=tableau::D[2][5]*K[5][j];sum+=tableau::D[2][6]*K[6][j];sum+=tableau::D[2][7]*K[7][j];sum+=tableau::D[2][8]*K[8][j];sum+=tableau::D[2][9]*K[9][j];sum+=tableau::D[2][10]*K[10][j];sum+=tableau::D[2][11]*K[11][j];sum+=tableau::D[2][12]*K[12][j];sum+=tableau::D[2][13]*K[13][j];sum+=tableau::D[2][14]*K[14][j];sum+=tableau::D[2][15]*K[15][j];F[5][j]=h*sum;}
for(int j=First;j<Last;++j){double sum=0;sum+=tableau::D[3][0]*K[0][j];sum+=tableau::D[3][5]*K[5][j];sum+=tableau::D[3][6]*K[6][j];sum+=tableau::D[3][7]*K[7][j];sum+=tableau::D[3][8]*K[8][j];sum+=tableau::D[3][9]*K[9][j];sum+=tableau::D[3][10]*K[10][j];sum+=tableau::D[3][11]*K[11][j];sum+=tableau::D[3][12]*K[12][j];sum+=tableau::D[3][13]*K[13][j];sum+=tableau::D[3][14]*K[14][j];sum+=tableau::D[3][15]*K[15][j];F[6][j]=h*sum;}
}
// Interpolation-only stages need six geometric components until an exit is
// found. The ray ODE is independent of Q/OPL/orientation. Exit replay computes
// all19 components in the original order before evaluating those outputs.
inline void rhs_ray(const State& y,State& f,const Dispersion& m){
    Vec3 pos{y[0],y[1],y[2]},d{y[3],y[4],y[5]};double n=m.n0*(1-.5*m.A*(pos.x*pos.x+pos.y*pos.y));if(!(n>0)||!std::isfinite(n))throw std::runtime_error("GRIN integration left positive-index domain");
    Vec3 grad{-m.n0*m.A*pos.x,-m.n0*m.A*pos.y,0};Vec3 bend=(grad-d*dot(d,grad))/n;
    f[0]=d.x;f[1]=d.y;f[2]=d.z;f[3]=bend.x;f[4]=bend.y;f[5]=bend.z;
}
inline void rhs(const State& y,State& f,const Dispersion& m,const Mat3& R,bool identity_rotation=false){
    Vec3 pos{y[0],y[1],y[2]},d{y[3],y[4],y[5]};double n=m.n0*(1-.5*m.A*(pos.x*pos.x+pos.y*pos.y));if(!(n>0)||!std::isfinite(n))throw std::runtime_error("GRIN integration left positive-index domain");
    Vec3 grad{-m.n0*m.A*pos.x,-m.n0*m.A*pos.y,0};Vec3 bend=(grad-d*dot(d,grad))/n;
    f[0]=d.x;f[1]=d.y;f[2]=d.z;f[3]=bend.x;f[4]=bend.y;f[5]=bend.z;f[6]=n;
    // The generator is exactly skew. Its diagonal products cancel and
    // each lower entry is the negated corresponding upper entry. Accumulate
    // the two nonzero products in the same row order as the full product.
    const double w01=bend.x*d.y-d.x*bend.y,w02=bend.x*d.z-d.x*bend.z,w12=bend.y*d.z-d.y*bend.z;
    for(int b=0;b<3;++b){f[7+b]=w01*y[10+b]+w02*y[13+b];f[10+b]=-w01*y[7+b]+w12*y[13+b];f[13+b]=-w02*y[7+b]-w12*y[10+b];}
    Vec3 world=identity_rotation?d:to_world(d,R);f[16]=world.x*world.x;f[17]=world.y*world.y;f[18]=world.z*world.z;
}
inline double initial_step(const State& y,const State& f,const Dispersion& m,const Mat3& R,double bound,double cap,double rtol,double atol,bool identity_rotation=false){
    State scale,y1,f1;double d0=0,d1=0,d2=0;for(int j=0;j<N;++j){scale[j]=atol+std::abs(y[j])*rtol;double a=y[j]/scale[j],b=f[j]/scale[j];d0+=a*a;d1+=b*b;}d0=std::sqrt(d0/N);d1=std::sqrt(d1/N);
    double h0=std::min(bound,(d0<1e-5||d1<1e-5)?1e-6:.01*d0/d1);for(int j=0;j<N;++j)y1[j]=y[j]+h0*f[j];rhs(y1,f1,m,R,identity_rotation);
    for(int j=0;j<N;++j){double v=(f1[j]-f[j])/scale[j];d2+=v*v;}d2=std::sqrt(d2/N)/h0;
    double h1=d1<=1e-15&&d2<=1e-15?std::max(1e-6,h0*1e-3):std::pow(.01/std::max(d1,d2),.125);
    return std::min({100*h0,h1,bound,cap});
}
} // detail

struct DensePiece {
    double s0=0,h=0,end=1;Vec3 origin;Mat3 R;
    std::array<double,6> old{};std::array<std::array<double,6>,7> F{};
    std::array<detail::Polynomial,3> local,world;
    double value(int j,double u)const{double v=0;for(int i=0;i<7;++i){v+=F[6-i][j];v*=i%2==0?u:1-u;}return v+old[j];}
    Vec3 position(double u)const{return to_world({value(0,u),value(1,u),value(2,u)},R)+origin;}
    Vec3 direction(double u)const{Vec3 d=to_world({value(3,u),value(4,u),value(5,u)},R);return d/norm(d);}
    void prepare_polynomials(){
        for(int a=0;a<3;++a){auto& p=local[a];p={};for(int i=0;i<7;++i){p.c[0]+=F[6-i][a];auto c=p.c;
            if(i%2==0){for(int j=p.degree+1;j>=1;--j)p.c[j]=c[j-1];p.c[0]=0;}
            else{for(int j=p.degree+1;j>=1;--j)p.c[j]=c[j]-c[j-1];p.c[0]=c[0];}++p.degree;}
            p.c[0]+=old[a];p.trim();}
        for(int a=0;a<3;++a){auto& p=world[a];p={};p.degree=7;for(int k=0;k<8;++k)p.c[k]=(R(a,0)*local[0].c[k]+R(a,1)*local[1].c[k])+R(a,2)*local[2].c[k];p.c[0]+=origin[a];p.trim();}
    }
};
struct GrinCurve {
    Vec3 position,direction,inward,orientation;Mat3 Q;
    double local_n=0,opl=0,arc=0,pz_error=0,transport_error=0;int face=-1;int accepted=0,rejected=0;
    std::vector<DensePiece> pieces;
    template<class Callback> void crossings(int axis,const double* planes,size_t count,bool born,Callback&& emit)const{
        if(axis<0||axis>2)throw std::runtime_error("Invalid GRIN beam axis");
        if(!count)return;
        for(size_t pi=0;pi<pieces.size();++pi){const auto& piece=pieces[pi];
            detail::crossings_polynomial(piece.world[axis],piece.end,planes,count,born&&pi==0,[&](size_t index,double u,double derivative){
                Vec3 point=piece.position(u),dir=piece.direction(u);
                if(dir[axis]*derivative<=0)throw std::runtime_error("GRIN dense direction and plane crossing disagree");
                emit(index,point,dir);
            });
        }
    }

};

inline void propagate(const GrinModel& model,Vec3 position,Vec3 direction,double wl,GrinCurve& out,double rtol=2e-11,double atol=2e-12){
    if(!(rtol>0&&atol>0)||rtol>2e-11||atol>2e-12)throw std::runtime_error("GRIN tolerances may not exceed validated reference tolerances");
    const auto material=dispersion(model,wl);if(!(material.n0*(1-.5*material.A*model.radius*model.radius)>0))throw std::runtime_error("GRIN index must be positive across the aperture");
    bool identity_rotation=true;for(int a=0;a<3;++a)for(int b=0;b<3;++b)identity_rotation=identity_rotation&&(model.R(a,b)==(a==b?1.:0.));
    Vec3 p=to_local(position-model.origin,model.R),d=to_local(direction,model.R);double dn=norm(d);if(!(dn>0)||!std::isfinite(dn))throw std::runtime_error("Invalid GRIN ray direction");d=d/dn;
    detail::State y{},f{},yn{},fn{},tmp{};std::array<detail::State,16> K{};
    y[0]=p.x;y[1]=p.y;y[2]=p.z;y[3]=d.x;y[4]=d.y;y[5]=d.z;y[7]=y[11]=y[15]=1.;detail::rhs(y,f,material,model.R,identity_rotation);
    const double bound=std::max(1000.,100*model.length),cap=material.A>0?std::min(model.max_step,.15/std::sqrt(material.A)):model.max_step;
    double h_abs=detail::initial_step(y,f,material,model.R,bound,cap,rtol,atol,identity_rotation),s=0.;out.pieces.clear();if(out.pieces.capacity()<32)out.pieces.reserve(32);out.accepted=out.rejected=0;out.face=-1;
    for(int iteration=0;iteration<20000&&s<bound;++iteration){
        bool rejected=false;double h=0,next=0;const double minimum=10*(std::nextafter(s,INF)-s);
        for(int retry=0;;++retry){if(retry>1000)throw std::runtime_error("GRIN step rejection did not converge");h_abs=std::min(h_abs,cap);if(h_abs<minimum)throw std::runtime_error("GRIN required step is below floating precision");next=std::min(s+h_abs,bound);h=next-s;K[0]=f;
            for(int stage=1;stage<12;++stage){detail::mix_stage(stage,y,h,K,tmp);detail::rhs(tmp,K[stage],material,model.R,identity_rotation);}
            for(int j=0;j<detail::N;++j){double sum=0;sum+=tableau::B[0]*K[0][j];sum+=tableau::B[5]*K[5][j];sum+=tableau::B[6]*K[6][j];sum+=tableau::B[7]*K[7][j];sum+=tableau::B[8]*K[8][j];sum+=tableau::B[9]*K[9][j];sum+=tableau::B[10]*K[10][j];sum+=tableau::B[11]*K[11][j];yn[j]=y[j]+h*sum;}detail::rhs(yn,fn,material,model.R,identity_rotation);K[12]=fn;
            double e5=0,e3=0;for(int j=0;j<detail::N;++j){double a=0,b=0;a+=tableau::E5[0]*K[0][j];b+=tableau::E3[0]*K[0][j];a+=tableau::E5[5]*K[5][j];b+=tableau::E3[5]*K[5][j];a+=tableau::E5[6]*K[6][j];b+=tableau::E3[6]*K[6][j];a+=tableau::E5[7]*K[7][j];b+=tableau::E3[7]*K[7][j];a+=tableau::E5[8]*K[8][j];b+=tableau::E3[8]*K[8][j];a+=tableau::E5[9]*K[9][j];b+=tableau::E3[9]*K[9][j];a+=tableau::E5[10]*K[10][j];b+=tableau::E3[10]*K[10][j];a+=tableau::E5[11]*K[11][j];b+=tableau::E3[11]*K[11][j];double scale=atol+std::max(std::abs(y[j]),std::abs(yn[j]))*rtol;a/=scale;b/=scale;e5+=a*a;e3+=b*b;}
            double error=e5==0&&e3==0?0:h*e5/std::sqrt((e5+.01*e3)*detail::N);if(!std::isfinite(error))throw std::runtime_error("GRIN error estimate is not finite");
            if(error<1){double factor=error==0?10.:std::min(10.,.9*std::pow(error,-.125));if(rejected)factor=std::min(1.,factor);h_abs=h*factor;break;}h_abs=h*std::max(.2,.9*std::pow(error,-.125));rejected=true;++out.rejected;
        }
        for(int stage=13;stage<16;++stage){detail::mix_stage<6>(stage,y,h,K,tmp);detail::rhs_ray(tmp,K[stage],material);}
        DensePiece piece;piece.s0=s;piece.h=h;std::copy_n(y.begin(),6,piece.old.begin());piece.origin=model.origin;piece.R=model.R;
        for(int j=0;j<6;++j){double delta=yn[j]-y[j];piece.F[0][j]=delta;piece.F[1][j]=h*K[0][j]-delta;piece.F[2][j]=2*delta-h*(fn[j]+K[0][j]);}detail::dense_rows<0,6>(h,K,piece.F);
        piece.prepare_polynomials();std::array<detail::Polynomial,3> boundary{};
        boundary[0]=piece.local[2];boundary[0].degree=7;for(int k=0;k<8;++k)boundary[0].c[k]-=model.tx*piece.local[0].c[k]+model.ty*piece.local[1].c[k];boundary[0].trim();
        boundary[1]=piece.local[2];for(int k=0;k<=boundary[1].degree;++k)boundary[1].c[k]=-boundary[1].c[k];boundary[1].c[0]+=model.length;
        if(!detail::radial_interior(piece.local[0],piece.local[1],model.radius)){boundary[2].degree=14;boundary[2].c[0]=model.radius*model.radius;for(int a=0;a<2;++a)for(int j=0;j<8;++j)for(int k=0;k<8;++k)boundary[2].c[j+k]-=piece.local[a].c[j]*piece.local[a].c[k];boundary[2].trim();}
        double chosen=INF;int face=-1;for(int b=0;b<3;++b){auto candidates=detail::roots(boundary[b],0.,1.,true);auto derivative=boundary[b].derivative();for(int j=0;j<candidates.size;++j){double u=candidates.x[j];if(u<=1e-12||derivative.value(u)>=0)continue;
                Vec3 point{piece.local[0].value(u),piece.local[1].value(u),piece.local[2].value(u)};double lower=point.z-model.tx*point.x-model.ty*point.y,upper=model.length-point.z,radial=model.radius*model.radius-point.x*point.x-point.y*point.y;if(std::min({lower,upper,radial})<-1e-8)continue;
                if(face>=0&&std::abs(u-chosen)*h<1e-9)throw std::runtime_error("GRIN ray hits an unresolved sharp rim");if(u<chosen){chosen=u;face=b==0?1:b==1?2:0;}
            }}
        if(face>=0)piece.end=chosen;out.pieces.push_back(std::move(piece));++out.accepted;
        if(face>=0){const auto& last=out.pieces.back();for(int j=0;j<6;++j)tmp[j]=last.value(j,chosen);
            // Only a boundary endpoint needs the dense optical-path, full Q,
            // and orientation-integral state. Retain all19 adaptive states and
            // stages; form these13 dense components exactly once at the exit.
            for(int stage=13;stage<16;++stage){detail::mix_stage(stage,y,h,K,tmp);detail::rhs(tmp,K[stage],material,model.R,identity_rotation);}
            std::array<detail::State,7> endpointF;
            for(int j=6;j<detail::N;++j){double delta=yn[j]-y[j];endpointF[0][j]=delta;endpointF[1][j]=h*K[0][j]-delta;endpointF[2][j]=2*delta-h*(fn[j]+K[0][j]);}
            detail::dense_rows<6,19>(h,K,endpointF);
            for(int j=0;j<6;++j)tmp[j]=last.value(j,chosen);
            for(int j=6;j<detail::N;++j){double value=0;for(int i=0;i<7;++i){value+=endpointF[6-i][j];value*=i%2==0?chosen:1-chosen;}tmp[j]=value+y[j];}
            Vec3 endp{tmp[0],tmp[1],tmp[2]},endd{tmp[3],tmp[4],tmp[5]};Mat3 Q;for(int j=0;j<9;++j)Q.v[j]=tmp[7+j];
            double raw=std::abs(norm(endd)-1);for(int a=0;a<3;++a)for(int b=0;b<3;++b){double v=0;for(int k=0;k<3;++k)v+=Q(k,a)*Q(k,b);raw=std::max(raw,std::abs(v-(a==b?1.:0.)));}Vec3 transported=to_world(d,Q);for(int a=0;a<3;++a)raw=std::max(raw,std::abs(transported[a]-endd[a]));
            double determinant=Q(0,0)*(Q(1,1)*Q(2,2)-Q(1,2)*Q(2,1))-Q(0,1)*(Q(1,0)*Q(2,2)-Q(1,2)*Q(2,0))+Q(0,2)*(Q(1,0)*Q(2,1)-Q(1,1)*Q(2,0));raw=std::max(raw,std::abs(determinant-1));if(raw>2e-8)throw std::runtime_error("GRIN raw direction/polarization transport invariant failed");
            // Two Newton polar iterations are a bounded machine-precision
            // cleanup of an already validated near-orthogonal proper matrix.
            for(int step=0;step<2;++step){Mat3 gram,nextQ;for(int a=0;a<3;++a)for(int b=0;b<3;++b){double v=0;for(int k=0;k<3;++k)v+=Q(k,a)*Q(k,b);gram.v[3*a+b]=(a==b?1.5:0.)-.5*v;}for(int a=0;a<3;++a)for(int b=0;b<3;++b){double v=0;for(int k=0;k<3;++k)v+=Q(a,k)*gram(k,b);nextQ.v[3*a+b]=v;}Q=nextQ;}
            endd=endd/norm(endd);const double localn=material.n0*(1-.5*material.A*(endp.x*endp.x+endp.y*endp.y)),nstart=material.n0*(1-.5*material.A*(p.x*p.x+p.y*p.y));double pz=std::abs(localn*endd.z-nstart*d.z);if(pz>2e-8)throw std::runtime_error("GRIN optical-momentum invariant failed");
            out.position=to_world(endp,model.R)+model.origin;out.direction=to_world(endd,model.R);Vec3 normal=face==1?Vec3{-model.tx,-model.ty,1}:face==2?Vec3{0,0,-1}:Vec3{-endp.x,-endp.y,0};out.inward=to_world(normal/norm(normal),model.R);out.local_n=localn;out.opl=tmp[6];out.arc=s+chosen*h;out.face=face;out.orientation={tmp[16],tmp[17],tmp[18]};out.pz_error=pz;out.transport_error=raw;
            Mat3 temp;for(int a=0;a<3;++a)for(int b=0;b<3;++b){double v=0;for(int k=0;k<3;++k)v+=model.R(a,k)*Q(k,b);temp.v[3*a+b]=v;}for(int a=0;a<3;++a)for(int b=0;b<3;++b){double v=0;for(int k=0;k<3;++k)v+=temp(a,k)*model.R(b,k);out.Q.v[3*a+b]=v;}return;
        }
        s=next;y=yn;f=fn;
    }
    throw std::runtime_error("GRIN ray did not reach a boundary within the validated step/arc bound");
}
}} // optical::grin
