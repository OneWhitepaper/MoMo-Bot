#pragma once
template<class Guard> std::string consume_gate_intent(int parent,const std::string& body,Guard current){
  current();auto used=below(parent,"consumed",O_CREAT|O_EXCL|O_WRONLY,0400);write_bytes(used.fd(),body);sync(used.fd());sync(parent);current();auto rd=below(parent,"consumed",O_RDONLY|O_NONBLOCK);require(same_node(identify(used.fd()),identify(rd.fd()))&&read_bytes(rd.fd(),body.size())==body,"diagnostic_gate_consume");eof(rd.fd());return diagnostic_hash(body);
}
struct GatePins {unsigned uid=0,port=0;uint64_t dev=0,ino=0,gate_dev=0,gate_ino=0,node_dev=0,node_ino=0;std::string origin,boot,owner,loader;};
class DiagnosticGateOwner {
  const DiagnosticSelection target; const GatePins pins; const std::string operation, path;
  Descriptor root{open("/",O_RDONLY|O_DIRECTORY|O_CLOEXEC)},run=directory(root.fd(),"run",false),dir=directory(run.fd(),"momo-fleet-diagnostic",true);
  Descriptor listener{socket(AF_UNIX,SOCK_SEQPACKET|SOCK_NONBLOCK|SOCK_CLOEXEC,0)};
  std::unique_ptr<Descriptor> task,peer,gate_socket;struct stat named{};pid_t pid=0;std::string ticks,invocation,job,reply_cookie,consumed;
  static std::string text(const std::string& p,size_t limit){Descriptor fd(open(p.c_str(),O_RDONLY|O_CLOEXEC));std::string result;std::array<char,4096> buf{};for(;;){auto n=read(fd.fd(),buf.data(),buf.size());require(n>=0&&result.size()+size_t(n)<=limit,"diagnostic_gate_proc");if(!n)return result;result.append(buf.data(),size_t(n));}}
  static std::string link(const std::string& p){std::array<char,512> b{};auto n=readlink(p.c_str(),b.data(),b.size());require(n>0&&n<ssize_t(b.size()),"diagnostic_gate_link");return std::string(b.data(),n);}
  static std::string hex(const uint8_t* value,size_t n){std::string h;const char* x="0123456789abcdef";for(size_t i=0;i<n;i++){h+=x[value[i]>>4];h+=x[value[i]&15];}return h;}
  static std::string stat_start(const std::string& base){const auto raw=text(base+"stat",4096);auto end=raw.rfind(')');require(end!=std::string::npos,"diagnostic_gate_pid");std::istringstream fields(raw.substr(end+2));std::string value;int parent=0;require(bool(fields>>value>>parent)&&parent==1&&value!="Z","diagnostic_gate_parent");for(int i=5;i<=22;i++)require(bool(fields>>value),"diagnostic_gate_stat");require(value.size()<=20&&value.find_first_not_of("0123456789")==std::string::npos,"diagnostic_gate_stat");return value;}
  void socket_name()const{rebind_directory(root.fd(),"run",run.fd(),false);rebind_directory(run.fd(),"momo-fleet-diagnostic",dir.fd(),true);require(same_node(named,locate(dir.fd(),(target.slug+".sock").c_str())),"diagnostic_gate_rebound");}
  void held_gate_ports()const{
    const auto base="/proc/"+std::to_string(pid)+"/net/";for(auto name:{"tcp","tcp6"}){std::istringstream input(text(base+name,65536));std::string line;require(bool(std::getline(input,line)),"diagnostic_gate_sockets");while(std::getline(input,line)){std::istringstream fields(line);std::string index,local,remote,state;require(bool(fields>>index>>local>>remote>>state)&&state!="0A","diagnostic_gate_foreign_listener");}}
  }
  std::string image(bool node)const{return node?"/opt/momo/releases/"+target.version+"-"+target.archive+"/runtime/node":"/usr/libexec/momo-fleet/diagnostic-gate-v1";}
  void gate_handles(const std::string& b,bool node) const {
    Descriptor table(open((b+"fd").c_str(),O_RDONLY|O_DIRECTORY|O_CLOEXEC));
    if(!node)inventory(table.fd(),{"0","1","2","3","4"});
    const auto channel=identify(gate_socket->fd());auto stream=fdopendir(openat(table.fd(),".",O_DIRECTORY|O_RDONLY|O_CLOEXEC));require(stream,"diagnostic_gate_handles");
    try{for(;;){errno=0;auto* item=readdir(stream);if(!item){require(!errno,"diagnostic_gate_handles");break;}std::string n=item->d_name;if(n=="."||n=="..")continue;
      struct stat st{};require(fstatat(table.fd(),n.c_str(),&st,0)==0,"diagnostic_gate_handle");bool original=st.st_dev==channel.st_dev&&st.st_ino==channel.st_ino;
      if(node){require(!original,"diagnostic_gate_inherited");continue;}
      if(n=="3")require(original&&S_ISSOCK(st.st_mode),"diagnostic_gate_socket");
      else if(n=="4")require(S_ISREG(st.st_mode)&&!st.st_uid&&!st.st_gid&&(st.st_mode&07777)==0755&&st.st_nlink==1&&st.st_dev==pins.node_dev&&st.st_ino==pins.node_ino,"diagnostic_gate_exec_handle");
      else require(S_ISCHR(st.st_mode)&&st.st_rdev==makedev(1,3),"diagnostic_gate_stdio");
    }}catch(...){closedir(stream);throw;}require(!closedir(stream),"diagnostic_gate_handles");
  }
  void loader_mount(const std::string& b) const {
    const auto rootpath=b+"root";for(const std::string path:{"/etc/ld.so.cache","/lib/ld-linux-aarch64.so.1","/usr/lib/aarch64-linux-gnu/libc.so.6","/usr/lib/aarch64-linux-gnu/libdl.so.2","/usr/lib/aarch64-linux-gnu/libgcc_s.so.1","/usr/lib/aarch64-linux-gnu/libm.so.6","/usr/lib/aarch64-linux-gnu/libpthread.so.0","/usr/lib/aarch64-linux-gnu/libstdc++.so.6"}){struct stat host{},view{};require(stat(path.c_str(),&host)==0&&stat((rootpath+path).c_str(),&view)==0&&S_ISREG(host.st_mode)&&same_node(host,view),"diagnostic_gate_loader");}
    struct stat preload{};require(lstat((rootpath+"/etc/ld.so.preload").c_str(),&preload)<0&&errno==ENOENT,"diagnostic_gate_preload");
  }
  void measure(bool node) const {
    socket_name();pollfd p{task->fd(),POLLIN,0};require(poll(&p,1,0)==0,"diagnostic_gate_gone");const auto b="/proc/"+std::to_string(pid)+"/",exe=image(node),g="/system.slice/"+target.unit;
    require(stat_start(b)==ticks&&text(b+"cgroup",512)=="0::"+g+"\n"&&text("/proc/sys/kernel/random/boot_id",64)==pins.boot+"\n","diagnostic_gate_identity");
    auto ptrace=text("/proc/sys/kernel/yama/ptrace_scope",8);require(ptrace=="2\n"||ptrace=="3\n","diagnostic_gate_ptrace");
    struct stat ns{},actual{};require(stat((b+"ns/net").c_str(),&ns)==0&&ns.st_dev==pins.dev&&ns.st_ino==pins.ino&&link(b+"exe")==exe&&stat((b+"exe").c_str(),&actual)==0&&actual.st_dev==(node?pins.node_dev:pins.gate_dev)&&actual.st_ino==(node?pins.node_ino:pins.gate_ino),"diagnostic_gate_image");
    gate_handles(b,node);loader_mount(b);auto status=text(b+"status",8192);std::istringstream lines(status);std::string line;unsigned seen=0;
    while(std::getline(lines,line)){std::istringstream row(line);std::string key,v,extra;row>>key;
      if(key=="Uid:"||key=="Gid:"){for(int i=0;i<4;i++)require(bool(row>>v)&&v==std::to_string(pins.uid),"diagnostic_gate_ids");require(!(row>>extra),"diagnostic_gate_ids");++seen;}
      if(key=="Groups:"){if(row>>v)require(v==std::to_string(pins.uid)&&!(row>>extra),"diagnostic_gate_groups");++seen;}
      if(key=="CapEff:"||key=="CapPrm:"||key=="CapInh:"||key=="CapBnd:"||key=="CapAmb:"||key=="TracerPid:"||key=="NoNewPrivs:"||key=="Seccomp:"){require(bool(row>>v)&&(key=="NoNewPrivs:"?v=="1":key=="Seccomp:"?v=="2":v.find_first_not_of('0')==std::string::npos),"diagnostic_gate_privileges");++seen;}}
    require(seen==11,"diagnostic_gate_privileges");
    const std::vector<std::string> args=node?std::vector<std::string>{exe,"/opt/momo/releases/"+target.version+"-"+target.archive+"/payload/node_modules/momobot/cli.js","serve","--port",std::to_string(pins.port),"--data-dir","/var/lib/openmausbot/"+target.slug+"/.openmausbot","--public-url",pins.origin,"--label",target.slug,"--no-pair"}:std::vector<std::string>{exe,target.slug};std::string cmd;for(const auto& a:args){cmd+=a;cmd+='\0';}require(text(b+"cmdline",8192)==cmd,"diagnostic_gate_argv");
    auto env=text(b+"environ",65536);std::string expected="INVOCATION_ID="+invocation;unsigned found=0;for(size_t at=0;at<env.size();){auto end=env.find('\0',at);require(end!=std::string::npos,"diagnostic_gate_env");if(env.compare(at,14,"INVOCATION_ID=")==0){require(env.substr(at,end-at)==expected,"diagnostic_gate_invocation");++found;}at=end+1;}require(found==1&&stat_start(b)==ticks&&poll(&p,1,0)==0,"diagnostic_gate_pid");
  }
 public:
  DiagnosticGateOwner(const DiagnosticSelection& t,const GatePins& p,const std::string& child):target(t),pins(p),operation(child),path("/run/momo-fleet-diagnostic/"+t.slug+".sock"){
    require(diagnostic_uuid(child)&&path.size()<sizeof(sockaddr_un::sun_path),"diagnostic_gate_name");sockaddr_un address{};address.sun_family=AF_UNIX;memcpy(address.sun_path,path.c_str(),path.size()+1);
    require(launch_wire::setup(listener.fd())&&bind(listener.fd(),reinterpret_cast<sockaddr*>(&address),sizeof(address))==0,"diagnostic_gate_listen");named=locate(dir.fd(),(t.slug+".sock").c_str());require(S_ISSOCK(named.st_mode)&&!named.st_uid&&!named.st_gid&&!(named.st_mode&077)&&listen(listener.fd(),1)==0,"diagnostic_gate_listen");}
  ~DiagnosticGateOwner(){struct stat s{};if(fstatat(dir.fd(),(target.slug+".sock").c_str(),&s,AT_SYMLINK_NOFOLLOW)==0&&same_node(s,named))unlinkat(dir.fd(),(target.slug+".sock").c_str(),0);}
  const GatePins& proof()const{return pins;}
  void live()const{measure(true);}
  template<class Guard> std::string release(Manager& manager,const DiagnosticPacket& packet,uint64_t boot_limit,Guard current){
    auto var=directory(root.fd(),"var",false),lib=directory(var.fd(),"lib",false),journal=directory(lib.fd(),".momo-diagnostic",true),child=directory(journal.fd(),operation.c_str(),true);
    const auto fresh=[&]{struct stat s{};require(fstatat(child.fd(),"consumed",&s,AT_SYMLINK_NOFOLLOW)!=0&&errno==ENOENT,"diagnostic_consumed");};fresh();current();
    const auto ctx=manager.diagnostic_issue(current);std::istringstream issued(ctx);std::string job_path,extra;require(bool(issued>>reply_cookie>>job>>job_path)&&!(issued>>extra)&&job_path=="/org/freedesktop/systemd1/job/"+job,"diagnostic_gate_job");
    const auto wait=[&](int fd){const auto limit=std::min(boot_limit,diagnostic_millis()+8000);for(;;){current();require(diagnostic_millis()<limit,"diagnostic_gate_timeout");pollfd p{fd,POLLIN,0};int n=poll(&p,1,20);require(n>=0&&(!n||p.revents==POLLIN),"diagnostic_gate_transport");if(n)return;}};
    wait(listener.fd());peer=std::make_unique<Descriptor>(accept4(listener.fd(),nullptr,nullptr,SOCK_CLOEXEC|SOCK_NONBLOCK));ucred connection{};socklen_t size=sizeof(connection);require(launch_wire::setup(peer->fd())&&getsockopt(peer->fd(),SOL_SOCKET,SO_PEERCRED,&connection,&size)==0&&size==sizeof(connection)&&!connection.uid&&!connection.gid,"diagnostic_gate_openfile");
    wait(peer->fd());const auto state=manager.diagnostic_started();std::istringstream active(state);std::string id;require(bool(active>>id>>invocation>>pid)&&!(active>>extra)&&pid>1&&job==id&&invocation.size()==32&&invocation.find_first_not_of("0123456789abcdef")==std::string::npos,"diagnostic_gate_manager");task=std::make_unique<Descriptor>(int(syscall(SYS_pidfd_open,pid,0)));ticks=stat_start("/proc/"+std::to_string(pid)+"/");gate_socket=std::make_unique<Descriptor>(open(("/proc/"+std::to_string(pid)+"/fd/3").c_str(),O_PATH|O_CLOEXEC));measure(false);
    const ucred tenant{pid,pins.uid,pins.uid};launch_wire::Frame ready{},empty=launch_wire::ready();require(launch_wire::receive(peer->fd(),ready,tenant,0)&&!memcmp(&ready,&empty,sizeof(ready)),"diagnostic_gate_ready");
    launch_wire::Frame frame{};memcpy(frame.magic,"MLG1",4);frame.phase=1;frame.expires_boot_ns=boot_limit*1000000ULL;require(getrandom(frame.challenge,32,0)==32&&launch_wire::valid(frame,1),"diagnostic_challenge");current();measure(false);require(launch_wire::send_frame(peer->fd(),frame),"diagnostic_gate_challenge");wait(peer->fd());launch_wire::Frame response{};frame.phase=2;require(launch_wire::receive(peer->fd(),response,tenant,0)&&!memcmp(&response,&frame,sizeof(frame)),"diagnostic_gate_prepare");
    current();measure(false);held_gate_ports();require(text("/sys/fs/cgroup/system.slice/"+target.unit+"/cgroup.procs",256)==std::to_string(pid)+"\n","diagnostic_gate_sibling");fresh();
    const auto body="MGC1 "+operation+" "+target.scope+" "+packet.effect+" "+packet.publication+" "+pins.owner+" "+pins.boot+" "+target.unit+" "+ctx+" "+invocation+" "+std::to_string(pid)+" "+ticks+" "+std::to_string(pins.gate_dev)+":"+std::to_string(pins.gate_ino)+" "+std::to_string(pins.node_dev)+":"+std::to_string(pins.node_ino)+" "+std::to_string(pins.dev)+":"+std::to_string(pins.ino)+" "+pins.loader+" "+hex(frame.challenge,32)+" "+std::to_string(boot_limit)+"\n";
    consumed=consume_gate_intent(child.fd(),body,current);
    frame.phase=3;measure(false);held_gate_ports();current();require(launch_wire::now()<frame.expires_boot_ns&&launch_wire::send_frame(peer->fd(),frame),"diagnostic_gate_release_unknown");current();const auto stop=std::min(boot_limit,diagnostic_millis()+8000);while(link("/proc/"+std::to_string(pid)+"/exe")==image(false)){current();require(diagnostic_millis()<stop&&poll(nullptr,0,10)>=0,"diagnostic_gate_exec_unknown");}measure(true);current();return job+" "+reply_cookie+" "+invocation+" "+std::to_string(pid)+" "+ticks+" "+consumed;
  }
};
