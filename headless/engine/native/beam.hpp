#pragma once
#include "geometry.hpp"
#include "grin.hpp"
#include <algorithm>
#include <array>
#include <cmath>
#include <map>
#include <memory>
#include <stdexcept>
#include <string>
#include <tuple>
#include <vector>

namespace optical {
// All-ray streaming central moments. No display selection or power cutoff.
struct Moments {
    uint64_t count=0; double w=0,w2=0; Vec3 mean{};
    std::array<double,9> m{};
    double cov(int i,int j)const{return m[3*i+j];}
    void add(Vec3 p,double weight,int dim=2) {
        if(!(weight>0))return;
        if(!std::isfinite(weight)||!std::isfinite(p.x)||!std::isfinite(p.y)||(dim==3&&!std::isfinite(p.z)))throw std::runtime_error("Invalid beam crossing");
        if(!count){count=1;w=weight;w2=weight*weight;mean=p;return;}
        const Vec3 delta=p-mean;const double total=w+weight,factor=w*weight/total,fraction=weight/total;
        for(int i=0;i<dim;i++)for(int j=0;j<dim;j++)m[3*i+j]+=(delta[i]*delta[j])*factor;
        for(int i=0;i<dim;i++)mean[i]+=delta[i]*fraction;
        count++;w=total;w2+=weight*weight;
    }
    void merge(const Moments& other,int dim=2){
        if(!other.count)return;if(!count){*this=other;return;}
        const Vec3 delta=other.mean-mean;const double total=w+other.w,factor=w*other.w/total,fraction=other.w/total;
        for(int i=0;i<dim;i++)for(int j=0;j<dim;j++)m[3*i+j]+=other.m[3*i+j]+(delta[i]*delta[j])*factor;
        for(int i=0;i<dim;i++)mean[i]+=delta[i]*fraction;
        count+=other.count;w=total;w2+=other.w2;
    }
};
struct PlaneMoments {
    uint64_t count=0;double w=0,w2=0;
    struct Mean {double x=0,y=0;double operator[](int i)const{return i?y:x;}} mean;
    // Symmetric 2x2 covariance numerator: xx,xy,yy. Exactly one cache line.
    std::array<double,3> m{};
    double cov(int i,int j)const{return m[i+j];}
    __attribute__((always_inline)) void add(Vec3 p,double weight){
        if(!(weight>0))return;
        if(!std::isfinite(weight)||!std::isfinite(p.x)||!std::isfinite(p.y))throw std::runtime_error("Invalid beam crossing");
        if(!count){count=1;w=weight;w2=weight*weight;mean={p.x,p.y};return;}
        const double dx=p.x-mean.x,dy=p.y-mean.y,total=w+weight,fraction=weight/total,factor=w*fraction;
        m[0]+=(dx*dx)*factor;m[1]+=(dx*dy)*factor;m[2]+=(dy*dy)*factor;
        mean.x+=dx*fraction;mean.y+=dy*fraction;count++;w=total;w2+=weight*weight;
    }
    static __attribute__((always_inline)) void add_pair(PlaneMoments& a,PlaneMoments& b,Vec3 p,Vec3 q,double weight){
        if(!(weight>0))return;
        if(!std::isfinite(weight)||!std::isfinite(p.x)||!std::isfinite(p.y)||!std::isfinite(q.x)||!std::isfinite(q.y))throw std::runtime_error("Invalid beam crossing");
        if(!a.count||!b.count){a.add(p,weight);b.add(q,weight);return;}
        using D2=double __attribute__((ext_vector_type(2)));
        const D2 x={p.x,q.x},y={p.y,q.y},mx={a.mean.x,b.mean.x},my={a.mean.y,b.mean.y},w={a.w,b.w};
        const D2 dx=x-mx,dy=y-my,total=w+weight,fraction=D2{weight,weight}/total,factor=w*fraction;
        const D2 xx=D2{a.m[0],b.m[0]}+(dx*dx)*factor;
        const D2 xy=D2{a.m[1],b.m[1]}+(dx*dy)*factor;
        const D2 yy=D2{a.m[2],b.m[2]}+(dy*dy)*factor;
        const D2 nx=mx+dx*fraction,ny=my+dy*fraction;
        a.m={xx[0],xy[0],yy[0]};b.m={xx[1],xy[1],yy[1]};
        a.mean={nx[0],ny[0]};b.mean={nx[1],ny[1]};a.w=total[0];b.w=total[1];
        a.count++;b.count++;a.w2+=weight*weight;b.w2+=weight*weight;
    }
    void merge(const PlaneMoments& other){
        if(!other.count)return;if(!count){*this=other;return;}
        const double dx=other.mean.x-mean.x,dy=other.mean.y-mean.y,total=w+other.w,fraction=other.w/total,factor=w*fraction;
        m[0]+=other.m[0]+dx*dx*factor;m[1]+=other.m[1]+dx*dy*factor;m[2]+=other.m[2]+dy*dy*factor;
        mean.x+=dx*fraction;mean.y+=dy*fraction;count+=other.count;w=total;w2+=other.w2;
    }
};
static_assert(sizeof(PlaneMoments)==64);
// Two neighboring planes share contiguous SIMD fields. Each lane retains
// its own count, weight and original scalar Welford arithmetic sequence.
class PlaneArray {
    struct alignas(16) Block {
        uint64_t count[2]{};
        double w[2]{},w2[2]{},x[2]{},y[2]{},xx[2]{},xy[2]{},yy[2]{};
    };
    static_assert(sizeof(Block)==128);
    std::vector<Block> blocks;
    size_t length=0;
public:
    struct View {
        uint64_t& count;double& w;double& w2;
        struct Mean {double& x;double& y;double operator[](int i)const{return i?y:x;}} mean;
        double& xx;double& xy;double& yy;
        double cov(int i,int j)const{return i+j==0?xx:i+j==1?xy:yy;}
        void add(Vec3 p,double weight){
            if(!(weight>0))return;
            if(!std::isfinite(weight)||!std::isfinite(p.x)||!std::isfinite(p.y))throw std::runtime_error("Invalid beam crossing");
            if(!count){count=1;w=weight;w2=weight*weight;mean.x=p.x;mean.y=p.y;return;}
            const double dx=p.x-mean.x,dy=p.y-mean.y,total=w+weight,fraction=weight/total,factor=w*fraction;
            xx+=(dx*dx)*factor;xy+=(dx*dy)*factor;yy+=(dy*dy)*factor;
            mean.x+=dx*fraction;mean.y+=dy*fraction;count++;w=total;w2+=weight*weight;
        }
        template<class Other> void merge(const Other& other){
            if(!other.count)return;
            if(!count){count=other.count;w=other.w;w2=other.w2;mean.x=other.mean.x;mean.y=other.mean.y;xx=other.cov(0,0);xy=other.cov(0,1);yy=other.cov(1,1);return;}
            const double dx=other.mean.x-mean.x,dy=other.mean.y-mean.y,total=w+other.w,fraction=other.w/total,factor=w*fraction;
            xx+=other.cov(0,0)+dx*dx*factor;xy+=other.cov(0,1)+dx*dy*factor;yy+=other.cov(1,1)+dy*dy*factor;
            mean.x+=dx*fraction;mean.y+=dy*fraction;count+=other.count;w=total;w2+=other.w2;
        }
    };
    size_t size()const{return length;}
    bool empty()const{return length==0;}
    void resize(size_t n){
        blocks.resize((n+1)/2);
        // A partially retained block can contain a destroyed vector lane.
        // Restore vector-like value initialization when that lane is exposed.
        if(n>length&&(length%2)){auto& b=blocks[length/2];b.count[1]=0;b.w[1]=b.w2[1]=b.x[1]=b.y[1]=b.xx[1]=b.xy[1]=b.yy[1]=0;}
        length=n;
    }
    View operator[](size_t j){auto& b=blocks[j/2];const int i=j%2;return {b.count[i],b.w[i],b.w2[i],{b.x[i],b.y[i]},b.xx[i],b.xy[i],b.yy[i]};}
    PlaneMoments operator[](size_t j)const{const auto& b=blocks[j/2];const int i=j%2;PlaneMoments m;m.count=b.count[i];m.w=b.w[i];m.w2=b.w2[i];m.mean={b.x[i],b.y[i]};m.m={b.xx[i],b.xy[i],b.yy[i]};return m;}
    __attribute__((always_inline)) void add_pair(size_t j,Vec3 p,Vec3 q,double weight){
        if(!(weight>0))return;
        if(!std::isfinite(weight)||!std::isfinite(p.x)||!std::isfinite(p.y)||!std::isfinite(q.x)||!std::isfinite(q.y))throw std::runtime_error("Invalid beam crossing");
        if(j%2||!blocks[j/2].count[0]||!blocks[j/2].count[1]){(*this)[j].add(p,weight);(*this)[j+1].add(q,weight);return;}
        using D2=double __attribute__((ext_vector_type(2)));
        auto read=[](const double* data){D2 v;__builtin_memcpy(&v,data,16);return v;};
        auto write=[](double* data,D2 v){__builtin_memcpy(data,&v,16);};
        auto& b=blocks[j/2];const D2 mx=read(b.x),my=read(b.y),w=read(b.w);
        const D2 dx=D2{p.x,q.x}-mx,dy=D2{p.y,q.y}-my,total=w+weight,fraction=D2{weight,weight}/total,factor=w*fraction;
        write(b.xx,read(b.xx)+(dx*dx)*factor);write(b.xy,read(b.xy)+(dx*dy)*factor);write(b.yy,read(b.yy)+(dy*dy)*factor);
        write(b.x,mx+dx*fraction);write(b.y,my+dy*fraction);write(b.w,total);write(b.w2,read(b.w2)+weight*weight);
        b.count[0]++;b.count[1]++;
    }
};
struct PlaneRows {
    std::array<PlaneArray,2> signs;
    explicit PlaneRows(size_t n=0){for(auto& a:signs)a.resize(n);}
    void ensure(size_t n){for(auto& a:signs)if(a.empty())a.resize(n);}
};
struct LegRows {
    Vec3 orientation{};bool finite_seen=false;std::array<PlaneRows,3> axis;
    explicit LegRows(size_t n=0){}
};
struct FaceMoments {
    Moments moments;Vec3 low{INF,INF,INF},high{-INF,-INF,-INF};int primitive=-1;
    void add(Vec3 p,double w){moments.add(p,w,3);for(int a=0;a<3;a++){low[a]=std::min(low[a],p[a]);high[a]=std::max(high[a],p[a]);}}
};
struct BeamSource {
    PlaneRows global,finite;std::vector<std::unique_ptr<LegRows>> legs;
    // parent,child,side(0=end,1=start),axis,sign(-1/1)
    std::map<std::array<int,5>,FaceMoments> faces;
    explicit BeamSource(size_t n=0):global(n),finite(n){}
};
class BeamCollector {
public:
    struct Segment {int source,leg;Vec3 origin,direction;double flux,k,wavelength,end;bool born;};
    std::vector<Segment> segments;
    // Dense GRIN coefficients exist only until this frame's complete-population
    // leg axes are known. They are measurement inputs, never a propagated-ray
    // cache across frames. Keep the independent integrated-direction gate.
    struct CurvePiece {
        std::array<std::array<double,8>,3> position,direction;
        double end,flux;int source,leg;bool born;
        grin::detail::Polynomial polynomial(int axis)const {
            grin::detail::Polynomial p;p.degree=7;
            std::copy(position[axis].begin(),position[axis].end(),p.c.begin());p.trim();return p;
        }
        static double value(const std::array<double,8>& p,double u){double v=p[7];for(int i=6;i>=0;--i)v=v*u+p[i];return v;}
        static std::array<Vec3,2> transverse_pair(const CurvePiece& piece,int a,int b,double t,double u){
            using D2=double __attribute__((ext_vector_type(2)));
            const D2 parameter={t,u};D2 x={piece.position[a][7],piece.position[a][7]},y={piece.position[b][7],piece.position[b][7]};
            for(int i=6;i>=0;--i){x=x*parameter+piece.position[a][i];y=y*parameter+piece.position[b][i];}
            return {Vec3{x[0],y[0],0},Vec3{x[1],y[1],0}};
        }
    };
    std::vector<CurvePiece> curve_pieces;
    // The retained face only needs each direction component's exact zero/sign
    // classification. Store that classification, not approximate directions.
    struct FaceEvent {int source,prior,next,primitive;Vec3 position;double flux,incoming_flux;std::uint8_t incoming_signs,outgoing_signs;};
    static_assert(sizeof(FaceEvent)==64);
    std::vector<FaceEvent> face_events;
    static std::uint8_t face_signs(Vec3 direction){
        std::uint8_t result=0;for(int a=0;a<3;++a){unsigned code=direction[a]==0?0:direction[a]>0?2:1;result|=std::uint8_t(code<<(2*a));}return result;
    }
    void accumulate_face(const FaceEvent& event,int side,int axis){
        unsigned code=((side?event.outgoing_signs:event.incoming_signs)>>(2*axis))&3;if(!code)return;
        auto& s=source(event.source);std::array<int,5> key{event.prior,event.next,side,axis,code==2?1:-1};
        auto& face=s.faces[key];face.primitive=event.primitive;face.add(event.position,side?event.flux:event.incoming_flux);
    }
    #ifdef BEAM_DEFER_PLANES
    bool defer_planes=true;
    #else
    bool defer_planes=false;
    #endif
    bool enabled=true;int global_axis=2;
    std::array<std::vector<double>,3> planes;
    std::vector<std::vector<int>> histories{{}};
    std::map<std::pair<int,int>,int> turns;
    std::map<int,BeamSource> sources;
    size_t crossing_operations=0;
    BeamCollector()=default;
    BeamCollector(int axis,std::array<std::vector<double>,3> p):global_axis(axis),planes(std::move(p)){}
    BeamSource& source(int id){auto it=sources.find(id);if(it==sources.end())it=sources.emplace(id,BeamSource(planes[global_axis].size())).first;return it->second;}
    LegRows& leg(BeamSource& s,int id){if(s.legs.size()<=size_t(id))s.legs.resize(id+1);if(!s.legs[id])s.legs[id]=std::make_unique<LegRows>(planes[0].size());return *s.legs[id];}
    void segment(int source_id,int leg_id,Vec3 o,Vec3 d,double flux,double k,double wavelength,double end,bool born){
        if(!enabled||!(flux>0))return;
        const bool finite_end=std::isfinite(end);auto& s=source(source_id);auto& l=leg(s,leg_id);
        if(finite_end){l.finite_seen=true;for(int a=0;a<3;a++)l.orientation[a]+=(flux*end)*(d[a]*d[a]);}
        if(defer_planes){segments.push_back({source_id,leg_id,o,d,flux,k,wavelength,end,born});return;}
        crossings(source_id,leg_id,o,d,flux,k,wavelength,end,born,-1);
    }
    void curve_crossings(const CurvePiece& piece,int selected_axis){
        auto& s=source(piece.source);auto& l=leg(s,piece.leg);
        for(int a=0;a<3;++a){
            if(selected_axis>=0&&a!=global_axis&&a!=selected_axis)continue;
            l.axis[a].ensure(planes[a].size());const int u=a==0?1:0,v=a==2?1:2;
            const auto p=piece.polynomial(a);
            #if defined(BEAM_PAIR) && defined(BEAM_AGGREGATE_LEGS)
            bool pending=false;size_t pending_index=0;double pending_t=0;int pending_sign=0;
            auto flush=[&](){if(pending){Vec3 uv{CurvePiece::value(piece.position[u],pending_t),CurvePiece::value(piece.position[v],pending_t),0};l.axis[a].signs[pending_sign][pending_index].add(uv,piece.flux);++crossing_operations;pending=false;}};
            #endif
            grin::detail::crossings_polynomial(p,piece.end,planes[a].data(),planes[a].size(),piece.born,[&](size_t j,double t,double derivative){
                const double direction=CurvePiece::value(piece.direction[a],t);
                if(direction*derivative<=0)throw std::runtime_error("GRIN dense direction and plane crossing disagree");
                const int sign=direction>0?1:0;
                #if defined(BEAM_PAIR) && defined(BEAM_AGGREGATE_LEGS)
                if(pending){
                    if(j==pending_index+1&&pending_index%2==0&&pending_sign==sign){
                        const auto points=CurvePiece::transverse_pair(piece,u,v,pending_t,t);
                        l.axis[a].signs[sign].add_pair(pending_index,points[0],points[1],piece.flux);crossing_operations+=2;pending=false;return;
                    }flush();
                }
                pending=true;pending_index=j;pending_t=t;pending_sign=sign;
                #else
                Vec3 uv{CurvePiece::value(piece.position[u],t),CurvePiece::value(piece.position[v],t),0};
                l.axis[a].signs[sign][j].add(uv,piece.flux);
                #ifndef BEAM_AGGREGATE_LEGS
                if(a==global_axis){s.global.signs[sign][j].add(uv,piece.flux);s.finite.signs[sign][j].add(uv,piece.flux);}
                #endif
                crossing_operations++;
                #endif
            });
            #if defined(BEAM_PAIR) && defined(BEAM_AGGREGATE_LEGS)
            flush();
            #endif
        }
    }
    void curve(int source_id,int leg_id,const grin::GrinCurve& curve,double flux,bool born){
        if(!enabled||!(flux>0))return;
        auto& s=source(source_id);auto& l=leg(s,leg_id);l.finite_seen=true;l.orientation=l.orientation+curve.orientation*flux;
        for(size_t i=0;i<curve.pieces.size();++i){
            const auto& dense=curve.pieces[i];CurvePiece piece;
            piece.end=dense.end;piece.flux=flux;piece.source=source_id;piece.leg=leg_id;piece.born=born&&i==0;
            for(int a=0;a<3;++a)std::copy_n(dense.world[a].c.begin(),8,piece.position[a].begin());
            // Expand exactly the same seventh-degree integrated-direction
            // interpolation as DensePiece::value, then transform its coefficients
            // into the world frame. Normalization cannot change its sign.
            std::array<std::array<double,8>,3> local{};
            for(int a=0;a<3;++a){auto& c=local[a];int degree=0;
                for(int k=0;k<7;++k){c[0]+=dense.F[6-k][3+a];const auto prior=c;
                    if(k%2==0){for(int j=degree+1;j>=1;--j)c[j]=prior[j-1];c[0]=0;}
                    else {for(int j=degree+1;j>=1;--j)c[j]=prior[j]-prior[j-1];c[0]=prior[0];}
                    ++degree;
                }c[0]+=dense.old[3+a];
            }
            for(int a=0;a<3;++a)for(int k=0;k<8;++k)piece.direction[a][k]=(dense.R(a,0)*local[0][k]+dense.R(a,1)*local[1][k])+dense.R(a,2)*local[2][k];
            if(defer_planes)curve_pieces.push_back(std::move(piece));else curve_crossings(piece,-1);
        }
    }
    void crossings(int source_id,int leg_id,Vec3 o,Vec3 d,double flux,double k,double wavelength,double end,bool born,int selected_axis){
        const bool finite_end=std::isfinite(end);auto& s=source(source_id);auto& l=leg(s,leg_id);
        for(int a=0;a<3;a++){
            if(selected_axis>=0&&a!=global_axis&&a!=selected_axis)continue;
            if(d[a]==0||(!finite_end&&a!=global_axis))continue;
            if(finite_end)l.axis[a].ensure(planes[a].size());
            const auto& p=planes[a];const bool pos=d[a]>0;const int sign=pos?1:0;
            // Binary search evaluates the same half-open distance predicates
            // as the reference; no coordinate-domain tolerance conversion.
            auto lower=[&](size_t j){const double t=(p[j]-o[a])/d[a];return pos?((t>1e-9)||(born&&std::abs(t)<=1e-9)):(t<=end+1e-9);};
            auto upper=[&](size_t j){const double t=(p[j]-o[a])/d[a];return pos?(t<=end+1e-9):((t>1e-9)||(born&&std::abs(t)<=1e-9));};
            size_t lo=0,hi=p.size();while(lo<hi){size_t mid=(lo+hi)/2;if(lower(mid))hi=mid;else lo=mid+1;}const size_t first=lo;
            hi=p.size();while(lo<hi){size_t mid=(lo+hi)/2;if(upper(mid))lo=mid+1;else hi=mid;}const size_t last=lo;
            const int u=a==0?1:0,v=a==2?1:2;
            #if defined(BEAM_PAIR) && defined(BEAM_AGGREGATE_LEGS)
            if(finite_end&&k==0){
                auto& rows=l.axis[a].signs[sign];size_t j=first;
                auto valid=[&](double t){return ((t>1e-9)||(born&&std::abs(t)<=1e-9))&&(t<=end+1e-9);};
                auto point=[&](double t){const double distance=std::max(t,0.0);return Vec3{o[u]+distance*d[u],o[v]+distance*d[v],0};};
                if(j%2&&j<last){const double t=(p[j]-o[a])/d[a];if(valid(t)){rows[j].add(point(t),flux);crossing_operations++;}j++;}
                for(;j+1<last;j+=2){
                    const double t0=(p[j]-o[a])/d[a],t1=(p[j+1]-o[a])/d[a];
                    if(valid(t0)&&valid(t1)){rows.add_pair(j,point(t0),point(t1),flux);crossing_operations+=2;}
                    else {if(valid(t0)){rows[j].add(point(t0),flux);crossing_operations++;}if(valid(t1)){rows[j+1].add(point(t1),flux);crossing_operations++;}}
                }
                if(j<last){const double t=(p[j]-o[a])/d[a];if(valid(t)){rows[j].add(point(t),flux);crossing_operations++;}}
                continue;
            }
            #endif
            for(size_t j=first;j<last;j++){
                const double t=(p[j]-o[a])/d[a];if(!((t>1e-9)||(born&&std::abs(t)<=1e-9))||!(t<=end+1e-9))continue;
                const double distance=std::max(t,0.0);Vec3 uv{o[u]+distance*d[u],o[v]+distance*d[v],0};
                const double weight=k==0?flux:flux*std::exp(-4000*3.14159265358979323846*k*distance/wavelength);
                #ifdef BEAM_AGGREGATE_LEGS
                if(a==global_axis&&!finite_end)s.global.signs[sign][j].add(uv,weight);
                #else
                if(a==global_axis){s.global.signs[sign][j].add(uv,weight);if(finite_end)s.finite.signs[sign][j].add(uv,weight);}
                #endif
                if(finite_end)l.axis[a].signs[sign][j].add(uv,weight);
                crossing_operations++;
            }
        }
    }
    static int dominant(Vec3 v){int a=0;for(int i=1;i<3;i++)if(v[i]>v[a])a=i;return a;}
    void complete_deferred(const std::map<int,std::vector<int>>& axes){
        if(!defer_planes)return;
        for(const auto& s:segments){auto it=axes.find(s.source);int axis=it==axes.end()||size_t(s.leg)>=it->second.size()?-1:it->second[s.leg];crossings(s.source,s.leg,s.origin,s.direction,s.flux,s.k,s.wavelength,s.end,s.born,axis);}
        for(const auto& piece:curve_pieces){auto it=axes.find(piece.source);int axis=it==axes.end()||size_t(piece.leg)>=it->second.size()?-1:it->second[piece.leg];curve_crossings(piece,axis);}
        // Axis selection is shared over the complete source/route population,
        // including legs that are finite only in another worker. Replaying in
        // capture order preserves every retained row's arithmetic and bounds.
        for(const auto& event:face_events){
            auto it=axes.find(event.source);if(it==axes.end())continue;
            for(int side=0;side<2;++side){int target=side?event.next:event.prior;
                if(target<0||size_t(target)>=it->second.size())continue;
                int axis=it->second[target];if(axis>=0)accumulate_face(event,side,axis);
            }
        }
        defer_planes=false;segments.clear();curve_pieces.clear();face_events.clear();finalize();
    }
    void complete_local(){
        if(!defer_planes){finalize();return;}std::map<int,std::vector<int>> axes;
        for(auto& [id,s]:sources){auto& a=axes[id];a.assign(s.legs.size(),-1);for(size_t i=0;i<s.legs.size();i++)if(s.legs[i]&&s.legs[i]->finite_seen)a[i]=dominant(s.legs[i]->orientation);}
        complete_deferred(axes);
    }
    void finalize(){
        #ifdef BEAM_AGGREGATE_LEGS
        for(auto& [id,source]:sources)for(int sign=0;sign<2;sign++)for(size_t j=0;j<planes[global_axis].size();j++){
            auto finite=source.finite.signs[sign][j];
            for(auto& leg:source.legs)if(leg&&!leg->axis[global_axis].signs[sign].empty())finite.merge(leg->axis[global_axis].signs[sign][j]);
            source.global.signs[sign][j].merge(finite);
        }
        #endif
    }
    void merge(const BeamCollector& other){
        std::vector<int> mapping(other.histories.size()),parent(other.histories.size()),code(other.histories.size());mapping[0]=0;
        for(auto& [key,child]:other.turns){parent[child]=key.first;code[child]=key.second;}
        for(size_t i=1;i<mapping.size();i++){const auto key=std::make_pair(mapping[parent[i]],code[i]);auto it=turns.find(key);if(it==turns.end()){mapping[i]=int(histories.size());auto h=histories[key.first];h.push_back(key.second);histories.push_back(std::move(h));turns.emplace(key,mapping[i]);}else mapping[i]=it->second;}
        auto merge_planes=[](PlaneRows& into,const PlaneRows& from){into.ensure(from.signs[0].size());for(int sign=0;sign<2;sign++)for(size_t j=0;j<from.signs[sign].size();j++)into.signs[sign][j].merge(from.signs[sign][j]);};
        for(auto& [source_id,from]:other.sources){auto& into=source(source_id);merge_planes(into.global,from.global);merge_planes(into.finite,from.finite);
            for(size_t i=0;i<from.legs.size();i++)if(from.legs[i]){const auto& a=*from.legs[i];auto& b=leg(into,mapping[i]);b.orientation=b.orientation+a.orientation;b.finite_seen|=a.finite_seen;for(int axis=0;axis<3;axis++)merge_planes(b.axis[axis],a.axis[axis]);}
            for(auto& [key,face]:from.faces){auto k=key;k[0]=mapping[key[0]];k[1]=mapping[key[1]];auto& to=into.faces[k];to.moments.merge(face.moments,3);to.primitive=face.primitive;for(int a=0;a<3;a++){to.low[a]=std::min(to.low[a],face.low[a]);to.high[a]=std::max(to.high[a],face.high[a]);}}
        }crossing_operations+=other.crossing_operations;
    }
    int turn(int source_id,int prior,int primitive,Vec3 p,Vec3 incoming,Vec3 outgoing,double flux,bool planar,bool guiding,bool reflected,double incoming_flux){
        if(!enabled||guiding)return prior;
        // Reflection history includes transmitted branches at oblique planes.
        const auto key=std::make_pair(prior,2*primitive+int(reflected));int next;
        auto it=turns.find(key);
        if(it==turns.end()){next=int(histories.size());auto history=histories[prior];history.push_back(key.second);histories.push_back(std::move(history));turns.emplace(key,next);}else next=it->second;
        auto& s=source(source_id);leg(s,next);
        if(planar){
            const FaceEvent event{source_id,prior,next,primitive,p,flux,incoming_flux,face_signs(incoming),face_signs(outgoing)};
            if(defer_planes)face_events.push_back(event);
            else for(int side=0;side<2;++side)for(int a=0;a<3;++a)accumulate_face(event,side,a);
        }
        return next;
    }
};
}
