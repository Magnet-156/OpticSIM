#pragma once
#include "geometry.hpp"
#include "boundary-media.hpp"
#include "contains4.hpp"
#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>
#include <numeric>
#include <stdexcept>
namespace optical {
inline double round_out(double x,bool up){if(std::isnan(x)||(up&&x==INF)||(!up&&x==-INF))return x;if(x==0)return up?std::numeric_limits<double>::denorm_min():-std::numeric_limits<double>::denorm_min();uint64_t b;std::memcpy(&b,&x,8);if((x>0)==up)b++;else b--;std::memcpy(&x,&b,8);return x;}
struct PreparedRay {
    Ray ray;Vec3 reciprocal_lo,reciprocal_hi,reciprocal_value,error_floor;std::array<bool,3> fast_axis;
    explicit PreparedRay(const Ray& r):ray(r){for(int a=0;a<3;a++){
        double d=r.direction[a],v=1/d;reciprocal_value[a]=v;reciprocal_lo[a]=round_out(v,false);reciprocal_hi[a]=round_out(v,true);
        double magnitude=std::abs(d);fast_axis[a]=magnitude>=0x1p-500&&magnitude<=0x1p500;
        error_floor[a]=std::numeric_limits<double>::min()*(std::abs(v)+1);
    }}
    bool quotient_enclosure(double numerator,int axis,double& low,double& high)const{
        if(!fast_axis[axis])return false;
        double q=numerator*reciprocal_value[axis];if(!std::isfinite(q))return false;
        // Three rounded operations (subtraction, reciprocal, product), plus
        // this inflation, fit well inside 32u. The normal-minimum floor covers
        // gradual underflow by over 2^50 times its worst absolute error.
        double error=0x1p-48*std::abs(q)+error_floor[axis];low=q-error;high=q+error;return true;
    }
    bool interval(const Bounds& b,double limit,double& entry)const {
        entry=0;if(!b.valid)return true;double leave=limit;
        for(int a=0;a<3;a++){
            const double d=ray.direction[a],o=ray.origin[a];if(d==0){if(o<b.low[a]||o>b.high[a])return false;continue;}
            const double n0=b.low[a]-o,n1=b.high[a]-o;double near,far,unused;
            if(!(quotient_enclosure(d>0?n0:n1,a,near,unused)&&quotient_enclosure(d>0?n1:n0,a,unused,far))){
                const double nl=round_out(n0,false),nh=round_out(n1,true),il=reciprocal_lo[a],ih=reciprocal_hi[a];
                if(!std::isfinite(il)||!std::isfinite(ih)||il==0||ih==0){near=round_out((d>0?nl:nh)/d,false);far=round_out((d>0?nh:nl)/d,true);}
                else {double q1=nl*il,q2=nl*ih,q3=nh*il,q4=nh*ih;near=round_out(std::min(std::min(q1,q2),std::min(q3,q4)),false);far=round_out(std::max(std::max(q1,q2),std::max(q3,q4)),true);}
            }
            entry=std::max(entry,near);leave=std::min(leave,far);if(leave<entry)return false;
        }return true;
    }
};
struct SpatialIndex {
    struct Node {Bounds bounds;int left=-1,right=-1,solid=-1,priority=0;};
    std::vector<Node> nodes;std::vector<int> unbounded_solids,unbounded_primitives;std::vector<std::vector<int>> solid_primitives,ownership_neighbors;
    std::vector<Hit> scratch;std::vector<uint64_t> stamps;uint64_t generation=0;
    static bool inside(const Bounds& b,Vec3 p){return !b.valid||(p.x>=b.low.x&&p.x<=b.high.x&&p.y>=b.low.y&&p.y<=b.high.y&&p.z>=b.low.z&&p.z<=b.high.z);}
    int build(std::vector<int>& ids,size_t lo,size_t hi,const std::vector<Solid>& solids){
        Node n;n.bounds.valid=true;n.bounds.low={INF,INF,INF};n.bounds.high={-INF,-INF,-INF};
        for(size_t i=lo;i<hi;i++){auto& b=solids[ids[i]].bounds;n.priority=std::max(n.priority,solids[ids[i]].id);for(int a=0;a<3;a++){n.bounds.low[a]=std::min(n.bounds.low[a],b.low[a]);n.bounds.high[a]=std::max(n.bounds.high[a],b.high[a]);}}
        int at=int(nodes.size());nodes.push_back(n);if(hi-lo==1){nodes[at].solid=ids[lo];return at;}
        int axis=0;for(int a=1;a<3;a++)if(n.bounds.high[a]-n.bounds.low[a]>n.bounds.high[axis]-n.bounds.low[axis])axis=a;
        size_t mid=(lo+hi)/2;std::nth_element(ids.begin()+lo,ids.begin()+mid,ids.begin()+hi,[&](int x,int y){const auto& a=solids[x].bounds;const auto& b=solids[y].bounds;return a.low[axis]+a.high[axis]<b.low[axis]+b.high[axis];});
        int left=build(ids,lo,mid,solids),right=build(ids,mid,hi,solids);nodes[at].left=left;nodes[at].right=right;return at;
    }
    void prepare(const std::vector<Primitive>& primitives,const std::vector<Solid>& solids){
        nodes.clear();unbounded_solids.clear();unbounded_primitives.clear();solid_primitives.assign(solids.size(),{});scratch.resize(primitives.size());stamps.assign(primitives.size(),0);generation=0;std::vector<int> ids;
        for(size_t i=0;i<solids.size();i++)(solids[i].bounds.valid?ids:unbounded_solids).push_back(int(i));if(!ids.empty())build(ids,0,ids.size(),solids);
        for(size_t i=0;i<primitives.size();i++){int slot=primitives[i].solid_slot;if(slot>=0&&size_t(slot)<solids.size()&&solids[slot].bounds.valid)solid_primitives[slot].push_back(int(i));else unbounded_primitives.push_back(int(i));}
        ownership_neighbors.assign(solids.size(),{});
        for(size_t i=0;i<solids.size();i++){const auto& a=solids[i].bounds;for(size_t j=0;j<solids.size();j++){const auto& b=solids[j].bounds;
            if(!a.valid||!b.valid||!(a.high.x<b.low.x||a.low.x>b.high.x||a.high.y<b.low.y||a.low.y>b.high.y||a.high.z<b.low.z||a.low.z>b.high.z))ownership_neighbors[i].push_back(int(j));
        }std::sort(ownership_neighbors[i].begin(),ownership_neighbors[i].end(),[&](int x,int y){return solids[x].id>solids[y].id;});}
        if(nodes.size()>4096)throw std::runtime_error("Spatial index exceeds validated prototype capacity");
    }
    int owner(const std::vector<Solid>& solids,Vec3 p)const {
        int result=0;for(int i:unbounded_solids)if(solids[i].id>result&&contains(solids[i],p))result=solids[i].id;
        if(nodes.empty())return result;std::array<int,128> todo;size_t top=0;todo[top++]=0;
        while(top){const auto& n=nodes[todo[--top]];if(n.priority<=result||!inside(n.bounds,p))continue;
            if(n.solid>=0){const auto& s=solids[n.solid];if(s.id>result&&contains(s,p))result=s.id;}
            else {if(top+2>todo.size())throw std::runtime_error("Spatial traversal capacity exceeded");int first=nodes[n.left].priority>nodes[n.right].priority?n.left:n.right;int last=first==n.left?n.right:n.left;todo[top++]=last;todo[top++]=first;}
        }return result;
    }
    std::array<int,4> owners4(const std::vector<Solid>& solids,const std::array<Vec3,4>& points,int solid_slot=-1)const {
        std::array<int,4> result{};Vec3 low=points[0],high=points[0];for(int j=1;j<4;j++)for(int a=0;a<3;a++){low[a]=std::min(low[a],points[j][a]);high[a]=std::max(high[a],points[j][a]);}
        auto resolve=[&](int i){const auto& s=solids[i];unsigned active=0;for(int j=0;j<4;++j)if(s.id>result[j])active|=1u<<j;unsigned mask=contains4_mask(s,points,active);for(int j=0;j<4;++j)if((mask>>j)&1)result[j]=s.id;};
        // A point inside this enclosing box can only belong to solids whose
        // enclosing boxes overlap it. Verify the complete query cloud lies
        // inside before using the prepared neighbor list; otherwise use BVH.
        if(solid_slot>=0&&size_t(solid_slot)<solids.size()&&solids[solid_slot].bounds.valid&&inside(solids[solid_slot].bounds,low)&&inside(solids[solid_slot].bounds,high)){
            for(int i:ownership_neighbors[solid_slot]){resolve(i);if(*std::min_element(result.begin(),result.end())>0)break;}return result;
        }
        for(int i:unbounded_solids)resolve(i);
        if(nodes.empty())return result;std::array<int,128> todo;size_t top=0;todo[top++]=0;
        while(top){const auto& n=nodes[todo[--top]];if(n.priority<=*std::min_element(result.begin(),result.end()))continue;const auto& b=n.bounds;
            if(high.x<b.low.x||low.x>b.high.x||high.y<b.low.y||low.y>b.high.y||high.z<b.low.z||low.z>b.high.z)continue;
            if(n.solid>=0)resolve(n.solid);
            else {if(top+2>todo.size())throw std::runtime_error("Spatial traversal capacity exceeded");int first=nodes[n.left].priority>nodes[n.right].priority?n.left:n.right;int last=first==n.left?n.right:n.left;todo[top++]=last;todo[top++]=first;}
        }return result;
    }
    Hit intersect(const std::vector<Primitive>& primitives,const std::vector<Solid>& solids,const Ray& ray){
        if(!ray.alive)return {};generation++;if(generation==0){std::fill(stamps.begin(),stamps.end(),0);generation=1;}
        const PreparedRay prepared(ray);double minimum=INF;const double tie_margin=(primitives.size()+1)*1e-10;
        auto resolve=[&](int ordinal){
            const auto& p=primitives[ordinal];Hit current;double offset=0;bool finished=false;
            for(int step=0;step<64;step++){
                Hit h=optical::intersect_limited(p,{ray.origin+ray.direction*offset,ray.direction,true},round_out(minimum+tie_margin,true),offset);if(!h.hit){finished=true;break;}
                double absolute=h.t+offset;if(absolute>round_out(minimum+tie_margin,true)){finished=true;break;}
                if(p.volume<0){current=h;finished=true;break;}
                Vec3 point=ray.origin+ray.direction*absolute;
                auto media=owners4(solids,{point-ray.direction*1e-7,point+ray.direction*1e-7,point-ray.direction*1.25e-8,point+ray.direction*1.25e-8},p.solid_slot);
                int a=media[0],b=media[1],a2=media[2],b2=media[3];
                auto resolved=resolve_boundary_media(solids,p,point,ray.direction,h.geometric_normal,media,[&](const auto& points){return owners4(solids,points,p.solid_slot);});a=resolved[0];b=resolved[1];
                if(a!=b&&(a==p.volume||b==p.volume)){h.t=absolute;h.before=a;h.after=b;current=h;finished=true;break;}offset=absolute+1e-8;
            }
            if(!finished)throw std::runtime_error("Too many hidden boundary crossings resolving nested solids");
            if(current.hit){minimum=std::min(minimum,current.t);scratch[ordinal]=current;stamps[ordinal]=generation;}
        };
        // Unbounded supported surfaces stay in the exact candidate path.
        for(int i:unbounded_primitives)resolve(i);
        if(!nodes.empty()){
            struct Entry {int node;double near;};std::array<Entry,128> todo;size_t top=0;double root;if(prepared.interval(nodes[0].bounds,INF,root))todo[top++]={0,root};
            while(top){Entry entry=todo[--top];if(entry.near>round_out(minimum+tie_margin,true))continue;const auto& n=nodes[entry.node];
                if(n.solid>=0){for(int i:solid_primitives[n.solid])resolve(i);}
                else {double l,r;double limit=round_out(minimum+tie_margin,true);bool left=prepared.interval(nodes[n.left].bounds,limit,l),right=prepared.interval(nodes[n.right].bounds,limit,r);if(top+2>todo.size())throw std::runtime_error("Spatial traversal capacity exceeded");
                    if(left&&right){if(l<r){todo[top++]={n.right,r};todo[top++]={n.left,l};}else{todo[top++]={n.left,l};todo[top++]={n.right,r};}}
                    else if(left)todo[top++]={n.left,l};else if(right)todo[top++]={n.right,r};
                }
            }
        }
        // Replay original order, including its tolerance-chain and priority
        // semantics. The N*tolerance margin retains every possible tie winner.
        Hit best;int priority=-1;
        for(size_t i=0;i<primitives.size();i++)if(stamps[i]==generation){const Hit& h=scratch[i];int volume=primitives[i].volume;if(volume<0){if(h.t<best.t)best=h;}else if(h.t<best.t-1e-10||(std::abs(h.t-best.t)<=1e-10&&volume>priority)){best=h;priority=volume;}}
        return best;
    }
};
}
