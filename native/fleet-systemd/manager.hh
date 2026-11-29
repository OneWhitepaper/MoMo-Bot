#include "diagnostic-manager.hh"
struct sd_bus;
struct sd_bus_message;
struct BusError { const char* name; const char* message; int needs_free; };

class DiagnosticStartContext {
 public:
  struct Job { uint32_t id; std::string path; };
  struct Reply { uint64_t cookie; Job job; };
  static Job job(const std::string& path) {
    const std::string prefix = "/org/freedesktop/systemd1/job/";
    require(path.compare(0, prefix.size(), prefix) == 0, "diagnostic_job_path");
    const auto suffix = path.substr(prefix.size());
    require(!suffix.empty() && suffix.size() <= 10 && suffix.front() != '0', "diagnostic_job_path");
    uint64_t n = 0;
    for (char c : suffix) { require(c >= '0' && c <= '9', "diagnostic_job_path"); n = n * 10 + unsigned(c - '0'); }
    require(n <= UINT32_MAX, "diagnostic_job_path");
    return {static_cast<uint32_t>(n), path};
  }
  void baseline() { require(!admitted && !attempted, "diagnostic_baseline"); admitted = true; }
  void observe(uint32_t id, const char* path) {
    require(admitted && path && job(path).id == id && (!seen.id || (seen.id == id && seen.path == path)), "diagnostic_foreign_job");
    seen = {id, path};
  }
  void event(uint32_t id, const char* path, bool added, const char* result) {
    observe(id, path);
    require(!removed, "diagnostic_job_replaced");
    if (added) { require(!added_seen, "diagnostic_job_duplicate"); added_seen = true; }
    else { require(result && std::string(result) == "done", "diagnostic_job_failed"); removed = true; }
  }
  void live(uint32_t id, const char* path, const char* type, const char* state) {
    observe(id, path);
    require(!removed && type && std::string(type) == "start" && state &&
      (std::string(state) == "waiting" || std::string(state) == "running"), "diagnostic_job_conflict");
  }
  template<class Guard, class Dispatch> Reply issue(Guard current, Dispatch dispatch) {
    require(admitted && !attempted, "diagnostic_start_replay");
    current(); attempted = true;
    auto response = dispatch(); current();
    require(response.cookie > 0, "diagnostic_reply_cookie");
    observe(response.job.id, response.job.path.c_str()); issued = response;
    return response;
  }
  void invalidate() { admitted=false; attempted=true; issued={}; }
  const Reply& reply() const { require(issued.cookie && issued.job.id, "diagnostic_start_unissued"); return issued; }
 private:
  Job seen{};
  Reply issued{};
  bool admitted=false, attempted=false, added_seen=false, removed=false;
};

class Manager {
 public:
  explicit Manager(pid_t parent) : main_pid(parent) {
    library = dlopen("libsystemd.so.0", RTLD_NOW | RTLD_LOCAL);
    require(library != nullptr, "manager_unavailable");
    bus_new = symbol<decltype(bus_new)>("sd_bus_new");
    address = symbol<decltype(address)>("sd_bus_set_address");
    start = symbol<decltype(start)>("sd_bus_start");
    get_fd = symbol<decltype(get_fd)>("sd_bus_get_fd");
    bus_unref = symbol<decltype(bus_unref)>("sd_bus_unref");
    message_unref = symbol<decltype(message_unref)>("sd_bus_message_unref");
    call = symbol<decltype(call)>("sd_bus_call_method");
    property = symbol<decltype(property)>("sd_bus_get_property");
    property_string = symbol<decltype(property_string)>("sd_bus_get_property_string");
    property_trivial = symbol<decltype(property_trivial)>("sd_bus_get_property_trivial");
    read = symbol<decltype(read)>("sd_bus_message_read");
    read_array = symbol<decltype(read_array)>("sd_bus_message_read_array");
    enter = symbol<decltype(enter)>("sd_bus_message_enter_container");
    leave = symbol<decltype(leave)>("sd_bus_message_exit_container");
    skip = symbol<decltype(skip)>("sd_bus_message_skip");
    process = symbol<decltype(process)>("sd_bus_process");
    is_signal = symbol<decltype(is_signal)>("sd_bus_message_is_signal");
    reply_cookie = symbol<decltype(reply_cookie)>("sd_bus_message_get_reply_cookie");
    message_path = symbol<decltype(message_path)>("sd_bus_message_get_path");
    require(bus_new(&bus) >= 0 && address(bus, "unix:path=/run/systemd/private") >= 0 && start(bus) >= 0, "manager_unavailable");
    struct ucred peer{}; socklen_t size = sizeof(peer);
    require(getsockopt(get_fd(bus), SOL_SOCKET, SO_PEERCRED, &peer, &size) == 0
      && size == sizeof(peer) && peer.uid == 0 && peer.gid == 0 && peer.pid == 1, "manager_peer");
    Message subscribed(*this);
    require(call(bus, destination, manager_path, manager_interface, "Subscribe", nullptr, &subscribed.value, "") >= 0, "manager_subscribe");
    Message unit(*this);
    require(call(bus, destination, manager_path, manager_interface, "GetUnit", nullptr, &unit.value, "s", unit_name) >= 0, "manager_unit");
    const char* path = nullptr;
    require(read(unit.value, "o", &path) > 0 && path != nullptr, "manager_unit");
    unit_path = path;
    snapshot = observe();
  }
  ~Manager() { if (bus && bus_unref) bus_unref(bus); if (library) dlclose(library); }
  Manager(const Manager&) = delete;
  Manager& operator=(const Manager&) = delete;
  void validate() {
    for (int count = 0; count < 16384; ++count) {
      Message received(*this);
      const auto result = process(bus, &received.value);
      if (armed && received.value) signal(received.value);
      require(result >= 0, "manager_disconnected");
      if (result == 0) break;
      require(count != 16383, "manager_event_overflow");
    }
    require(observe() == snapshot, "manager_changed");
    jobs();
    units();
  }
  void arm() { validate(); armed = true; }
  bool own_stop_pending() {
    if (trivial<uint32_t>(service_interface, "MainPID", 'u') != static_cast<uint32_t>(main_pid)) return false;
    Message pending(*this);
    require(call(bus, destination, manager_path, manager_interface, "ListJobs", nullptr, &pending.value, "") >= 0
      && enter(pending.value, 'a', "(usssoo)") > 0, "manager_jobs");
    bool stopping = false;
    for (;;) {
      const auto result = enter(pending.value, 'r', "usssoo"); require(result >= 0, "manager_jobs"); if (!result) break;
      uint32_t id = 0; const char *name = nullptr, *type = nullptr, *state = nullptr, *path = nullptr, *unit = nullptr;
      require(read(pending.value, "usssoo", &id, &name, &type, &state, &path, &unit) > 0 && name && type
        && leave(pending.value) >= 0, "manager_jobs");
      stopping = stopping || (std::string(name) == unit_name && (std::string(type) == "stop" || std::string(type) == "restart"));
    }
    require(leave(pending.value) >= 0, "manager_jobs");
    return stopping;
  }
  void legacy_files(bool masked) {
    for (const auto directory_path : {"/etc/systemd/system", "/run/systemd/system", "/usr/lib/systemd/system", "/usr/local/lib/systemd/system", "/lib/systemd/system"}) {
      const int raw = open(directory_path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
      if (raw < 0) { require(errno == ENOENT, "retirement_required"); continue; }
      auto directory = Descriptor(raw);
      verify_directory(identify(raw), false);
      const auto copied = dup(raw);
      require(copied >= 0, "directory stream");
      DIR* stream = fdopendir(copied);
      if (!stream) { close(copied); throw Refusal{"directory stream"}; }
      bool safe = true;
      for (;;) {
        errno = 0; const auto* entry = readdir(stream);
        if (!entry) { safe = safe && errno == 0; break; }
        const std::string name(entry->d_name);
        if (!relevant(name)) continue;
        if (!diag.target.unit.empty()&&std::string(directory_path)=="/etc/systemd/system"&&(name==diag.target.unit||name==diag.target.unit+".d"))continue;
        if (name == unit_name && std::string(directory_path) == "/etc/systemd/system") continue;
        if (masked && fixed_mask(name) && std::string(directory_path) == "/etc/systemd/system") {
          std::array<char, 64> target{};
          const auto count = readlinkat(raw, name.c_str(), target.data(), target.size());
          if (count == 9 && std::string(target.data(), 9) == "/dev/null") continue;
        }
        safe = false;
      }
      require(closedir(stream) == 0 && safe, "retirement_required");
    }
  }
  void mask() {
    Message masked(*this);
    require(call(bus, destination, manager_path, manager_interface, "MaskUnitFiles", nullptr, &masked.value,
      "asbb", 2, "openmausbot-fleet.service", "openmausbot@.service", 0, 0) >= 0, "mask_unknown");
    Message reloaded(*this);
    require(call(bus, destination, manager_path, manager_interface, "Reload", nullptr, &reloaded.value, "") >= 0, "reload_unknown");
    legacy_files(true);
    validate();
  }
  void diagnostic_select(const DiagnosticSelection& target) {
    const auto& slug = target.slug;
    require(armed && diag.target.unit.empty() && slug.size() >= 2 && slug.size() <= 31 && slug[0] >= 'a' && slug[0] <= 'z' &&
      slug.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789-") == std::string::npos && target.unit == "openmausbot@"+slug+".service", "diagnostic_select");
    for (const auto* pin : {&target.scope, &target.fragment, &target.selection, &target.isolation, &target.gate, &target.archive})
      require(pin->size()==64 && pin->find_first_not_of("0123456789abcdef")==std::string::npos, "diagnostic_selection_pin");
    legacy_files(true);validate();diag.target=target;
  }
  void diagnostic_reload(){ diagnostic_reload([]{}); }
  template<class Guard> void diagnostic_reload(Guard current){
    require(!diag.target.unit.empty()&&!diag.reload&&!diag.configured,"diagnostic_reload");diag.reload=1;Message reply(*this);current();
    require(call(bus,destination,manager_path,manager_interface,"Reload",nullptr,&reply.value,"")>=0,"diagnostic_reload");
    current(); reload_cookie = cookie(reply);
    validate();require(diag.reload==3,"diagnostic_reload_events");Message load(*this);diag.load=1;current();
    require(call(bus,destination,manager_path,manager_interface,"LoadUnit",nullptr,&load.value,"s",diag.target.unit.c_str())>=0,"diagnostic_load");const char* path=nullptr;require(read(load.value,"o",&path)>0&&path,"diagnostic_load");diag.object=path;current();load_cookie=cookie(load);require(load_cookie>reload_cookie,"diagnostic_load_cookie");validate();diag.configured=true;diagnostic_effective(false);current();
  }
  enum class DiagnosticState { inactive, running, bootstrap };
  void diagnostic_effective(bool running){ measure_diagnostic(running ? DiagnosticState::running : DiagnosticState::inactive); }
 private:
  void measure_diagnostic(DiagnosticState state){
    require(diag.configured&&!diag.object.empty(),"diagnostic_configuration");
    auto field=[&](const char* iface,const char* key){char* raw=nullptr;require(property_string(bus,destination,diag.object.c_str(),iface,key,nullptr,&raw)>=0&&raw,"diagnostic_property");std::string out(raw);free(raw);return out;};
    const auto& t=diag.target;const auto dir="/etc/systemd/system/"+t.unit;
    auto active=field(unit_interface,"ActiveState"), sub=field(unit_interface,"SubState");
    const bool inactive=active=="inactive" && sub=="dead", running=active=="active" && sub=="running";
    require((state==DiagnosticState::inactive && inactive) || (state==DiagnosticState::running && running) ||
      (state==DiagnosticState::bootstrap && (inactive || running || (active=="activating" && sub=="start"))), "diagnostic_state");
    require(field(unit_interface,"Id")==t.unit&&field(unit_interface,"FragmentPath")==dir&&field(unit_interface,"LoadState")=="loaded"&&field(unit_interface,"UnitFileState")=="static"&&field(service_interface,"User")=="omb-"+t.slug&&field(service_interface,"Group")=="omb-"+t.slug&&field(service_interface,"Slice")=="system.slice"&&field(service_interface,"NetworkNamespacePath")=="/run/netns/momo-diagnostic-"+t.slug,"diagnostic_effective");
    auto strings=[&](const char* iface,const char* k){Message list(*this);require(property(bus,destination,diag.object.c_str(),iface,k,nullptr,&list.value,"as")>=0&&enter(list.value,'a',"s")>0,"diagnostic_array");std::vector<std::string> v;const char* e=nullptr;int result=0;while((result=read(list.value,"s",&e))>0){require(e&&v.size()<128,"diagnostic_array");v.emplace_back(e);}require(result==0&&leave(list.value)>=0,"diagnostic_array");return v;};
    require(strings(unit_interface,"DropInPaths")==std::vector<std::string>{dir+".d/90-momo-release.conf",dir+".d/95-momo-diagnostic.conf",dir+".d/99-momo-exec-gate.conf"}&&strings(unit_interface,"TriggeredBy").empty()&&strings(unit_interface,"Triggers").empty(),"diagnostic_dropins");
    for(const auto* k:{"Requires","Wants","Requisite","BindsTo","Upholds"})for(const auto& dep:strings(unit_interface,k))require(dep=="sysinit.target"||dep=="system.slice"||dep=="-.mount","diagnostic_dependencies");
    int needs=1,transient=1,nnp=0;uint64_t caps=1;uint32_t pid=1;require(property_trivial(bus,destination,diag.object.c_str(),unit_interface,"NeedDaemonReload",nullptr,'b',&needs)>=0&&!needs&&property_trivial(bus,destination,diag.object.c_str(),unit_interface,"Transient",nullptr,'b',&transient)>=0&&!transient&&property_trivial(bus,destination,diag.object.c_str(),service_interface,"NoNewPrivileges",nullptr,'b',&nnp)>=0&&nnp&&property_trivial(bus,destination,diag.object.c_str(),service_interface,"CapabilityBoundingSet",nullptr,'t',&caps)>=0&&!caps&&property_trivial(bus,destination,diag.object.c_str(),service_interface,"MainPID",nullptr,'u',&pid)>=0&&(inactive?pid==0:running?pid>1:pid!=1),"diagnostic_properties");
    auto scalar=[&](const char* key, char type, auto expected){
      decltype(expected) actual{}; require(property_trivial(bus,destination,diag.object.c_str(),service_interface,key,nullptr,type,&actual)>=0 && actual==expected,"diagnostic_isolation");
    };
    scalar("AmbientCapabilities",'t',uint64_t{0}); scalar("RestrictNamespaces",'t',uint64_t{0});
    scalar("PrivateDevices",'b',1); scalar("PrivateTmp",'b',1);
    require(field(service_interface,"ProtectSystem")=="strict" && field(service_interface,"ProtectHome")=="yes" &&
      strings(service_interface,"SystemCallArchitectures")==std::vector<std::string>{"native"},"diagnostic_isolation");
    auto filter=[&](const char* key, int allow, const std::vector<std::string>& expected){
      Message m(*this); int mode=-1;
      require(property(bus,destination,diag.object.c_str(),service_interface,key,nullptr,&m.value,"(bas)")>=0 &&
        enter(m.value,'r',"bas")>0 && read(m.value,"b",&mode)>0 && mode==allow && enter(m.value,'a',"s")>0,"diagnostic_filter");
      std::vector<std::string> values; const char* entry=nullptr; int n=0;
      while((n=read(m.value,"s",&entry))>0){ require(entry && values.size()<expected.size(),"diagnostic_filter"); values.emplace_back(entry); }
      std::sort(values.begin(),values.end());
      require(n==0 && leave(m.value)>=0 && leave(m.value)>=0 && values==expected,"diagnostic_filter");
    };
    filter("RestrictAddressFamilies",1,{"AF_INET"});
    filter("SystemCallFilter",0,{"io_uring_enter","io_uring_register","io_uring_setup","setns","unshare"});
    require(field(service_interface,"Restart")=="no"&&field(service_interface,"Type")=="simple"&&field(service_interface,"KillMode")=="control-group","diagnostic_restart");
    for(const char* k:{"ExecCondition","ExecStartPre","ExecStartPost","ExecReload","ExecStop","ExecStopPost"}){Message list(*this);require(property(bus,destination,diag.object.c_str(),service_interface,k,nullptr,&list.value,"a(sasbttttuii)")>=0&&enter(list.value,'a',"(sasbttttuii)")>0&&enter(list.value,'r',"sasbttttuii")==0&&leave(list.value)>=0,"diagnostic_aux_command");}
    Message files(*this); const char *file=nullptr,*name=nullptr;uint64_t flags=1;
    require(property(bus,destination,diag.object.c_str(),service_interface,"OpenFile",nullptr,&files.value,"a(sst)")>=0&&enter(files.value,'a',"(sst)")>0&&enter(files.value,'r',"sst")>0&&read(files.value,"sst",&file,&name,&flags)>0&&file&&name&&file=="/run/momo-fleet-diagnostic/"+t.slug+".sock"&&std::string(name)=="momo-launch-v1"&&!flags&&leave(files.value)>=0&&enter(files.value,'r',"sst")==0&&leave(files.value)>=0,"diagnostic_openfile");
    const std::string binary="/usr/libexec/momo-fleet/diagnostic-gate-v1";Message exec(*this);
    require(property(bus,destination,diag.object.c_str(),service_interface,"ExecStart",nullptr,&exec.value,"a(sasbttttuii)")>=0&&enter(exec.value,'a',"(sasbttttuii)")>0&&enter(exec.value,'r',"sasbttttuii")>0,"diagnostic_exec");const char* bin=nullptr;require(read(exec.value,"s",&bin)>0&&bin&&std::string(bin)==binary&&enter(exec.value,'a',"s")>0,"diagnostic_exec");
    for(const auto& wanted:std::vector<std::string>{binary,t.slug}){const char* arg=nullptr;require(read(exec.value,"s",&arg)>0&&arg&&arg==wanted,"diagnostic_exec");}const char* extra=nullptr;require(read(exec.value,"s",&extra)==0&&leave(exec.value)>=0&&skip(exec.value,"bttttuii")>0&&leave(exec.value)>=0&&enter(exec.value,'r',"sasbttttuii")==0&&leave(exec.value)>=0,"diagnostic_exec");
  }
 public:
  std::string diagnostic_configured_evidence() {
    validate(); diagnostic_effective(false);
    require(diag.configured && reload_cookie && load_cookie && !diag.object.empty(), "diagnostic_configuration");
    return std::to_string(reload_cookie)+" "+std::to_string(load_cookie)+" "+diag.object;
  }
  void diagnostic_inactive() {
    validate(); diagnostic_effective(false); diagnostic_no_job(); validate();
    start_context.baseline();
  }
  template<class Guard> std::string diagnostic_issue(Guard current) try {
    verify_selected_path(); validate(); measure_diagnostic(DiagnosticState::bootstrap);
    const auto reply = start_context.issue(current, [&] {
      Message response(*this);
      require(call(bus, destination, manager_path, manager_interface, "StartUnit", nullptr, &response.value, "ss",
        diag.target.unit.c_str(), "fail") >= 0, "diagnostic_start_unknown");
      const char* path = nullptr;
      require(read(response.value, "o", &path)>0 && path, "diagnostic_start_reply");
      return DiagnosticStartContext::Reply{cookie(response), DiagnosticStartContext::job(path)};
    });
    validate(); verify_selected_path(); measure_diagnostic(DiagnosticState::bootstrap); current();
    return std::to_string(reply.cookie)+" "+std::to_string(reply.job.id)+" "+reply.job.path;
  } catch (...) { start_context.invalidate(); throw; }
  std::string diagnostic_started() try {
    const auto& reply = start_context.reply(); validate(); diagnostic_effective(true); diagnostic_no_job();
    auto read_identity = [&] {
      Message m(*this); const void* bytes=nullptr; size_t size=0;
      require(property(bus,destination,diag.object.c_str(),unit_interface,"InvocationID",nullptr,&m.value,"ay")>=0 &&
        read_array(m.value,'y',&bytes,&size)>0 && bytes && size==16,"diagnostic_invocation");
      std::string id; constexpr char hex[]="0123456789abcdef";
      for(size_t i=0;i<size;i++){const auto b=static_cast<const unsigned char*>(bytes)[i];id+=hex[b>>4];id+=hex[b&15];}
      uint32_t pid=0; require(id!=std::string(32,'0') && property_trivial(bus,destination,diag.object.c_str(),service_interface,
        "MainPID",nullptr,'u',&pid)>=0 && pid>1,"diagnostic_invocation");
      return std::to_string(reply.job.id)+" "+id+" "+std::to_string(pid);
    };
    const auto observed = read_identity(); validate(); diagnostic_no_job();
    require(observed==read_identity() && (started_context.empty() || started_context==observed), "diagnostic_invocation_changed");
    started_context=observed; return observed;
  } catch (...) { start_context.invalidate(); throw; }
  std::string record() const { return snapshot; }
 private:
  static constexpr const char* destination = "org.freedesktop.systemd1";
  static constexpr const char* manager_path = "/org/freedesktop/systemd1";
  static constexpr const char* manager_interface = "org.freedesktop.systemd1.Manager";
  static constexpr const char* unit_interface = "org.freedesktop.systemd1.Unit";
  static constexpr const char* service_interface = "org.freedesktop.systemd1.Service";
  static constexpr const char* unit_name = "momo-fleet-parent.service";
  static constexpr const char* launcher = "/opt/openmausbot/fleet/server/native/fleet-systemd/linux-arm64-gnu/fleet-systemd-launch";
  void* library = nullptr; sd_bus* bus = nullptr; pid_t main_pid; bool armed = false;
  DiagnosticBus diag;
  DiagnosticStartContext start_context;
  uint64_t reload_cookie=0, load_cookie=0;
  std::string started_context;
  int (*reply_cookie)(sd_bus_message*,uint64_t*) = nullptr;
  std::string unit_path, snapshot;
  int (*bus_new)(sd_bus**) = nullptr;
  int (*address)(sd_bus*, const char*) = nullptr;
  int (*start)(sd_bus*) = nullptr;
  int (*get_fd)(sd_bus*) = nullptr;
  sd_bus* (*bus_unref)(sd_bus*) = nullptr;
  sd_bus_message* (*message_unref)(sd_bus_message*) = nullptr;
  int (*call)(sd_bus*, const char*, const char*, const char*, const char*, BusError*, sd_bus_message**, const char*, ...) = nullptr;
  int (*property)(sd_bus*, const char*, const char*, const char*, const char*, BusError*, sd_bus_message**, const char*) = nullptr;
  int (*property_string)(sd_bus*, const char*, const char*, const char*, const char*, BusError*, char**) = nullptr;
  int (*property_trivial)(sd_bus*, const char*, const char*, const char*, const char*, BusError*, char, void*) = nullptr;
  int (*read)(sd_bus_message*, const char*, ...) = nullptr;
  int (*read_array)(sd_bus_message*, char, const void**, size_t*) = nullptr;
  int (*enter)(sd_bus_message*, char, const char*) = nullptr;
  int (*leave)(sd_bus_message*) = nullptr;
  int (*skip)(sd_bus_message*, const char*) = nullptr;
  int (*process)(sd_bus*, sd_bus_message**) = nullptr;
  int (*is_signal)(sd_bus_message*, const char*, const char*) = nullptr;
  const char* (*message_path)(sd_bus_message*) = nullptr;
  template<typename T> T symbol(const char* name) {
    auto result = reinterpret_cast<T>(dlsym(library, name));
    require(result != nullptr, "manager_abi"); return result;
  }
  struct Message {
    explicit Message(Manager& owner) : manager(owner) {}
    ~Message() { if (value) manager.message_unref(value); }
    Manager& manager; sd_bus_message* value = nullptr;
  };
  void verify_selected_path() {
    require(diag.configured,"diagnostic_configuration"); Message selected(*this); const char* path=nullptr;
    require(call(bus,destination,manager_path,manager_interface,"GetUnit",nullptr,&selected.value,"s",diag.target.unit.c_str())>=0 &&
      read(selected.value,"o",&path)>0 && path && diag.object==path,"diagnostic_unit_identity");
  }
  uint64_t cookie(const Message& reply) {
    uint64_t value=0; require(reply.value && reply_cookie(reply.value,&value)>=0 && value, "diagnostic_reply_cookie"); return value;
  }
  void diagnostic_no_job() {
    Message m(*this); uint32_t id=1; const char* path=nullptr;
    require(property(bus,destination,diag.object.c_str(),unit_interface,"Job",nullptr,&m.value,"(uo)")>=0 &&
      read(m.value,"(uo)",&id,&path)>0 && !id && path && std::string(path)=="/", "diagnostic_selected_job");
  }
  std::string string(const char* interface, const char* name) {
    char* result = nullptr;
    require(property_string(bus, destination, unit_path.c_str(), interface, name, nullptr, &result) >= 0 && result, name);
    std::string copied(result); free(result); return copied;
  }
  template<typename T> T trivial(const char* interface, const char* name, char type) {
    T result{};
    require(property_trivial(bus, destination, unit_path.c_str(), interface, name, nullptr, type, &result) >= 0, name);
    return result;
  }
  bool relevant(const std::string& name) const {
    return name.find("openmausbot") != std::string::npos || name.find("momo-fleet") != std::string::npos;
  }
  bool fixed_mask(const std::string& name) const { return name == "openmausbot-fleet.service" || name == "openmausbot@.service"; }
  std::string observe() {
    require(string(unit_interface, "Id") == unit_name
      && string(unit_interface, "FragmentPath") == "/etc/systemd/system/momo-fleet-parent.service"
      && string(unit_interface, "ActiveState") == "active" && string(unit_interface, "SubState") == "running"
      && !trivial<int>(unit_interface, "NeedDaemonReload", 'b') && !trivial<int>(unit_interface, "Transient", 'b')
      && trivial<uint32_t>(service_interface, "MainPID", 'u') == static_cast<uint32_t>(main_pid), "manager_parent");
    Message drops(*this);
    require(property(bus, destination, unit_path.c_str(), unit_interface, "DropInPaths", nullptr, &drops.value, "as") >= 0
      && enter(drops.value, 'a', "s") > 0, "manager_dropins");
    const char* unused = nullptr;
    require(read(drops.value, "s", &unused) == 0 && leave(drops.value) >= 0, "manager_dropins");
    Message exec(*this);
    require(property(bus, destination, unit_path.c_str(), service_interface, "ExecStart", nullptr, &exec.value, "a(sasbttttuii)") >= 0
      && enter(exec.value, 'a', "(sasbttttuii)") > 0 && enter(exec.value, 'r', "sasbttttuii") > 0, "manager_exec");
    const char* binary = nullptr; const char* argument = nullptr;
    require(read(exec.value, "s", &binary) > 0 && binary && std::string(binary) == launcher
      && enter(exec.value, 'a', "s") > 0 && read(exec.value, "s", &argument) > 0 && argument && std::string(argument) == launcher
      && read(exec.value, "s", &unused) == 0 && leave(exec.value) >= 0 && skip(exec.value, "bttttuii") > 0
      && leave(exec.value) >= 0 && enter(exec.value, 'r', "sasbttttuii") == 0 && leave(exec.value) >= 0, "manager_exec");
    Message invocation(*this); const void* bytes = nullptr; size_t size = 0;
    require(property(bus, destination, unit_path.c_str(), unit_interface, "InvocationID", nullptr, &invocation.value, "ay") >= 0
      && read_array(invocation.value, 'y', &bytes, &size) > 0 && bytes && size == 16, "manager_invocation");
    const std::string hex = "0123456789abcdef"; std::string id;
    for (size_t at = 0; at < size; ++at) { const auto byte = static_cast<const unsigned char*>(bytes)[at]; id += hex[byte >> 4]; id += hex[byte & 15]; }
    require(id != std::string(32, '0'), "manager_invocation");
    const auto cgroup = string(service_interface, "ControlGroup");
    require(cgroup == "/system.slice/momo-fleet-parent.service", "manager_cgroup");
    const auto process_path = "/proc/" + std::to_string(main_pid);
    auto cgroup_file = Descriptor(open((process_path + "/cgroup").c_str(), O_RDONLY | O_CLOEXEC));
    std::array<char, 256> actual{}; const auto count = ::read(cgroup_file.fd(), actual.data(), actual.size());
    require(count > 0 && std::string(actual.data(), static_cast<size_t>(count)) == "0::" + cgroup + "\n", "manager_cgroup");
    return "{\"unit\":\"momo-fleet-parent.service\",\"mainPid\":" + std::to_string(main_pid)
      + ",\"invocation\":\"" + id + "\",\"cgroup\":\"" + cgroup + "\",\"peerPid\":1}";
  }
  void signal(sd_bus_message* received) {
    if (is_signal(received, manager_interface, "JobNew") > 0 || is_signal(received, manager_interface, "JobRemoved") > 0) {
      uint32_t id = 0; const char *path = nullptr, *unit = nullptr;
      require(read(received,"uos",&id,&path,&unit)>0&&unit&&path,"manager_job_changed");
      if(diag.selected(unit)) {
        const bool added=is_signal(received,manager_interface,"JobNew")>0; const char* result=nullptr;
        if(!added) require(read(received,"s",&result)>0,"diagnostic_job_result");
        start_context.event(id,path,added,result); return;
      }
      require(!relevant(unit),"manager_job_changed");
      return;
    }
    if (is_signal(received, manager_interface, "UnitNew") > 0 || is_signal(received, manager_interface, "UnitRemoved") > 0) {
      const char *unit = nullptr, *path = nullptr;
      require(read(received,"so",&unit,&path)>0&&unit&&path,"manager_unit_changed");if(diag.selected(unit)){require(diag.load==1&&is_signal(received,manager_interface,"UnitNew")>0&&diag.object==path,"diagnostic_unit_changed");diag.load=2;return;}require(!relevant(unit),"manager_unit_changed");
      return;
    }
    if(is_signal(received,manager_interface,"Reloading")>0&&diag.reload){int state=0;require(read(received,"b",&state)>0&&((diag.reload==1&&state)||(diag.reload==2&&!state)),"diagnostic_reload_changed");diag.reload++;return;}
    require(is_signal(received, manager_interface, "Reloading") <= 0
      && is_signal(received, manager_interface, "UnitFilesChanged") <= 0, "manager_configuration_changed");
    const char* path = message_path(received);
    if (path && unit_path == path && is_signal(received, "org.freedesktop.DBus.Properties", "PropertiesChanged") > 0) {
      const char* interface = nullptr;
      require(read(received, "s", &interface) > 0 && enter(received, 'a', "{sv}") > 0, "manager_signal");
      for (;;) {
        const auto result = enter(received, 'e', "sv"); require(result >= 0, "manager_signal"); if (!result) break;
        const char* key = nullptr; require(read(received, "s", &key) > 0 && key, "manager_signal");
        for (const auto important : {"MainPID", "ControlGroup", "InvocationID", "ExecStart", "DropInPaths", "FragmentPath", "Transient", "ActiveState", "SubState", "NeedDaemonReload", "UnitFileState"}) {
          require(std::string(key) != important, "manager_unit_changed");
        }
        require(skip(received, "v") > 0 && leave(received) >= 0, "manager_signal");
      }
      require(leave(received) >= 0, "manager_signal");
    }
  }
  void jobs() {
    Message jobs(*this);
    require(call(bus, destination, manager_path, manager_interface, "ListJobs", nullptr, &jobs.value, "") >= 0
      && enter(jobs.value, 'a', "(usssoo)") > 0, "manager_jobs");
    for (;;) {
      const auto result = enter(jobs.value, 'r', "usssoo"); require(result >= 0, "manager_jobs"); if (!result) break;
      uint32_t id = 0; const char *name = nullptr, *type = nullptr, *state = nullptr, *path = nullptr, *unit = nullptr;
      require(read(jobs.value, "usssoo", &id, &name, &type, &state, &path, &unit) > 0 && name && leave(jobs.value) >= 0, "manager_jobs");
      if (diag.selected(name)) {
        require(unit && diag.object==unit, "diagnostic_job_unit"); start_context.live(id,path,type,state);
      } else require(!relevant(name),"retirement_required");
    }
    require(leave(jobs.value) >= 0, "manager_jobs");
  }
  void units() {
    Message units(*this);
    require(call(bus, destination, manager_path, manager_interface, "ListUnits", nullptr, &units.value, "") >= 0
      && enter(units.value, 'a', "(ssssssouso)") > 0, "manager_units");
    for (;;) {
      const auto result = enter(units.value, 'r', "ssssssouso"); require(result >= 0, "manager_units"); if (!result) break;
      const char *name = nullptr, *description = nullptr, *load = nullptr, *active = nullptr, *sub = nullptr, *following = nullptr,
        *path = nullptr, *job_type = nullptr, *job_path = nullptr; uint32_t job = 0;
      require(read(units.value, "ssssssouso", &name, &description, &load, &active, &sub, &following, &path, &job, &job_type, &job_path) > 0 && name, "manager_units");
      if (diag.selected(name)) {
        require(diag.load && load && std::string(load)=="loaded" && path && diag.object==path && following && !*following, "diagnostic_unit_identity");
        if(job) { require(job_type && std::string(job_type)=="start", "diagnostic_job_type"); start_context.observe(job,job_path); }
      } else require(!relevant(name) || std::string(name) == unit_name
        || (fixed_mask(name) && std::string(load) == "masked" && std::string(active) == "inactive" && job == 0), "retirement_required");
      require(leave(units.value) >= 0, "manager_units");
    }
    require(leave(units.value) >= 0, "manager_units");
  }
};
