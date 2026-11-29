struct DiagnosticSelection {std::string unit,scope,fragment,selection,isolation,gate,archive,version,slug;uint64_t expires;};
struct DiagnosticBus {
  DiagnosticSelection target{};
  std::string object,job_path;
  unsigned reload=0,load=0,job=0,job_id=0;
  bool configured=false,started=false;
  bool selected(const char* name) const{return name&&!target.unit.empty()&&target.unit==name;}
};
