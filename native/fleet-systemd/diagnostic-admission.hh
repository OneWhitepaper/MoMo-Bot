#pragma once
#include <cstdint>
#include <string>
#include <stdexcept>

namespace fleet_diagnostic {
struct Binding {
  std::string owner, child, reservation, release, unit_hash, dropin_hash, boot, unit;
  int worker_pid;
  uint64_t worker_start;
  bool operator==(const Binding& b) const {return owner==b.owner&&child==b.child&&reservation==b.reservation&&release==b.release&&unit_hash==b.unit_hash&&dropin_hash==b.dropin_hash&&boot==b.boot&&unit==b.unit&&worker_pid==b.worker_pid&&worker_start==b.worker_start;}
};
struct Observation {Binding binding;uint64_t now_ns,expires_ns;uint32_t sequence;bool worker_alive;};
class Admission {
  enum class Stage {cold,publishing,files,reload,loading,loaded,configured,starting,issued,job,running,confirmed};
  const Binding binding;
  Stage stage=Stage::cold;
  uint32_t issued=0;
  uint64_t expiry=0, last=0;
  static void need(bool ok){if(!ok) throw std::runtime_error("diagnostic_native_conflict");}
  static bool hex(const std::string& s,size_t n){return s.size()==n&&s.find_first_not_of("abcdef0123456789")==std::string::npos;}
  void guard(const Observation& o,Stage expected,uint32_t seq){
    need(stage==expected&&o.worker_alive&&o.binding==binding&&o.sequence==seq&&o.now_ns>0&&o.now_ns>=last&&o.expires_ns>o.now_ns&&(!expiry||expiry==o.expires_ns));
    expiry=o.expires_ns;last=o.now_ns;
  }
 public:
  explicit Admission(const Binding& pin):binding(pin){
    const std::string prefix="openmausbot@",suffix=".service";const auto name=pin.unit;
    need(name.size()>=prefix.size()+suffix.size()+2&&name.size()<=prefix.size()+suffix.size()+31&&name.compare(0,prefix.size(),prefix)==0&&name.compare(name.size()-suffix.size(),suffix.size(),suffix)==0);
    const auto slug=name.substr(prefix.size(),name.size()-prefix.size()-suffix.size());
    need(slug.front()>='a'&&slug.front()<='z'&&slug.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789-")==std::string::npos);
    for(const auto* v:{&pin.owner,&pin.child,&pin.reservation,&pin.release,&pin.unit_hash,&pin.dropin_hash})need(hex(*v,64));
    need(pin.worker_pid>1&&pin.worker_start>0&&pin.boot.size()==36);
  }
  Admission(const Admission&)=delete;
  Admission& operator=(const Admission&)=delete;
  Admission(Admission&& previous) noexcept:binding(previous.binding),stage(previous.stage),issued(previous.issued),expiry(previous.expiry),last(previous.last){previous.stage=Stage::confirmed;}
  void publish(const Observation& o){guard(o,Stage::cold,7);stage=Stage::publishing;}
  void files(const Observation& o,const std::string& unit,const std::string& fragment,const std::string& dropin){guard(o,Stage::publishing,7);need(unit==binding.unit&&fragment==binding.unit_hash&&dropin==binding.dropin_hash);stage=Stage::files;}
  void begin_reload(const Observation& o){guard(o,Stage::files,7);stage=Stage::reload;}
  void reload_signal(const Observation& o,bool begin){guard(o,begin?Stage::reload:Stage::loading,7);stage=begin?Stage::loading:Stage::loaded;}
  void configured(const Observation& o){guard(o,Stage::loaded,7);stage=Stage::configured;}
  void start(const Observation& o,bool inactive){guard(o,Stage::configured,9);need(inactive);stage=Stage::starting;}
  void start_reply(const Observation& o,uint32_t id){guard(o,Stage::starting,9);need(id);issued=id;stage=Stage::issued;}
  void job(const Observation& o,const std::string& unit,uint32_t id,bool added,const std::string& result){guard(o,added?Stage::issued:Stage::job,9);need(unit==binding.unit&&id==issued&&result==(added?"":"done"));stage=added?Stage::job:Stage::running;}
  void active(const Observation& o,const std::string& invocation,uint32_t main_pid){guard(o,Stage::running,9);need(hex(invocation,32)&&invocation!=std::string(32,'0')&&main_pid>1);stage=Stage::confirmed;}
};
}
