#pragma once
#include "scene.hpp"
#include "bulk-mirror.hpp"
// Exact read-only dispatch specialization. Lifetime is one trace and the Scene
// must not mutate while any prepared pointer is used. All angle-dependent
// numerical functions and their rejection gates remain unchanged.
namespace optical {
struct PreparedCoating {
    enum class Kind {Empty,Missing,Response,Stack,Table};
    Kind kind=Kind::Empty;
    const CompiledCoating* entry=nullptr;
    const physics::ResponseProfile* profile=nullptr;
};
struct PreparedMaterial {Constants value{};bool present=false;};
struct PreparedWave {
    double wavelength=0;
    std::vector<PreparedMaterial> materials;
    std::vector<std::array<PreparedCoating,2>> coatings;
};
class PreparedPhysics {
    const Scene& scene_;
    std::vector<PreparedWave> waves_;
    bool dense_materials_=false;
    static void require(physics::Error e,const std::string& name){if(e!=physics::Error::Ok)throw std::runtime_error(name+": "+physics::error_text(e)+" (compiled physical evaluator code "+std::to_string(int(e))+")");}
public:
    explicit PreparedPhysics(const Scene& scene):scene_(scene){
        // Object ids are arbitrary input: excessive/sparse ids retain the exact
        // existing map lookup rather than allocating an unbounded dense array.
        int max_owner=0;dense_materials_=true;
        for(auto& entry:scene_.materials){max_owner=std::max(max_owner,entry.first);if(entry.first<0||entry.first>4096)dense_materials_=false;}
        for(const Source& source:scene_.sources)for(double wavelength:source.wavelengths){
            if(std::find_if(waves_.begin(),waves_.end(),[&](const PreparedWave& q){return q.wavelength==wavelength;})!=waves_.end())continue;
            PreparedWave wave;wave.wavelength=wavelength;
            if(dense_materials_){
                wave.materials.resize(size_t(max_owner)+1);
                for(const auto& [owner,entries]:scene_.materials)for(const Constants& c:entries)if(std::abs(c.wavelength-wavelength)<1e-13){wave.materials[size_t(owner)]={c,true};break;}
            }
            wave.coatings.resize(scene_.coating_data().size());
            for(size_t i=0;i<scene_.coating_data().size();i++)for(int reverse=0;reverse<2;reverse++){
                PreparedCoating& out=wave.coatings[i][reverse];const auto& entries=scene_.coating_data()[i];
                if(entries.empty())continue;
                out.kind=PreparedCoating::Kind::Missing;
                for(const auto& c:entries){
                    if(c.kind=="response"){
                        for(const auto& p:c.profiles)if(p.reverse==bool(reverse)&&std::abs(p.wavelength_um-wavelength)<1e-13){out.kind=PreparedCoating::Kind::Response;out.entry=&c;out.profile=&p;break;}
                        if(out.entry)break;
                    }else if(std::abs(c.wavelength-wavelength)<1e-13){out.kind=c.kind=="table"?PreparedCoating::Kind::Table:PreparedCoating::Kind::Stack;out.entry=&c;break;}
                }
            }
            waves_.push_back(std::move(wave));
        }
    }
    const PreparedWave& wave(double wavelength)const{
        // Exact equality preserves distinctions among arbitrarily close input
        // source wavelengths. Original matching tolerance is applied inside
        // each prepared material/coating selection, in its original order.
        for(const auto& w:waves_)if(w.wavelength==wavelength)return w;
        throw std::runtime_error("Source wavelength is not prepared");
    }
    Constants material(const PreparedWave& wave,int owner)const{
        if(!dense_materials_)return scene_.material(owner,wave.wavelength);
        if(owner>=0&&size_t(owner)<wave.materials.size()&&wave.materials[size_t(owner)].present)return wave.materials[size_t(owner)].value;
        // Preserve exact old diagnostics for nonexistent owners vs missing waves.
        return scene_.material(owner,wave.wavelength);
    }
    Constants material_at(const PreparedWave& wave,int owner,Vec3 point)const{auto value=material(wave,owner);if(!scene_.grins.empty()){auto it=scene_.grins.find(owner);if(it!=scene_.grins.end()){value.n=grin::local_index(it->second,point,wave.wavelength);value.k=0;}}return value;}
    physics::Amplitudes evaluate(const PreparedWave& wave,int index,double ci,double n1,double n2,bool reverse)const{
        const auto& binding=wave.coatings.at(size_t(index))[int(reverse)];physics::Amplitudes a;
        switch(binding.kind){
            case PreparedCoating::Kind::Response:{const auto& c=*binding.entry;require(physics::response(*binding.profile,wave.wavelength,ci,n1,n2,reverse,c.interpolate,false,a),c.name);return a;}
            case PreparedCoating::Kind::Table:{const auto& c=*binding.entry;require(physics::table(c.table,wave.wavelength,ci,n1,n2,c.mirror,a),c.name);return a;}
            case PreparedCoating::Kind::Stack:{const auto& c=*binding.entry;require(c.mirror&&c.layers.empty()?physics::bulk_mirror(n1,c.substrate,wave.wavelength,ci,a):physics::stack(n1,c.mirror?c.substrate:physics::Z(n2,0),c.layers.data(),c.layers.size(),wave.wavelength,ci,c.mirror,reverse,a),c.name);return a;}
            default:throw std::runtime_error("Coating wavelength or direction is not prepared");
        }
    }
};
}
