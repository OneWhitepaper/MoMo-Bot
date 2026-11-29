#pragma once
struct DiagnosticPacket {std::string child, effect, publication; unsigned sequence;};
bool diagnostic_uuid(const std::string& value) {
  if (value.size()!=36 || value[14]<'1' || value[14]>'8' || std::string("89ab").find(value[19])==std::string::npos) return false;
  for(size_t i=0;i<36;i++) { const bool dash=i==8||i==13||i==18||i==23;
    if(dash ? value[i]!='-' : std::string("0123456789abcdef").find(value[i])==std::string::npos) return false; }
  return true;
}
class DiagnosticSelector {
  Descriptor root{open("/",O_RDONLY|O_DIRECTORY|O_CLOEXEC)},etc=directory(root.fd(),"etc",false),bootstrap=directory(etc.fd(),"momo-fleet-bootstrap",false),file=below(bootstrap.fd(),"reopen.json",O_RDONLY|O_NONBLOCK);
  struct stat held=identify(file.fd()); std::string bytes;
  std::string read_selected() const {
    verify_directory(identify(root.fd()),false);rebind_directory(root.fd(),"etc",etc.fd(),false);rebind_directory(etc.fd(),"momo-fleet-bootstrap",bootstrap.fd(),false);
    auto opened=below(bootstrap.fd(),"reopen.json",O_RDONLY|O_NONBLOCK);auto s=identify(opened.fd());
    require(same_node(s,held)&&S_ISREG(s.st_mode)&&s.st_uid==0&&s.st_gid==0&&(s.st_mode&07777)==0400&&s.st_nlink==1&&s.st_size>0&&s.st_size<=512,"diagnostic_selector");
    auto text=read_bytes(opened.fd(),size_t(s.st_size));eof(opened.fd());require(same_node(locate(bootstrap.fd(),"reopen.json"),held),"diagnostic_selector");return text;
  }
 public:
  DiagnosticSelector():bytes(read_selected()){}
  void current() const {require(read_selected()==bytes,"diagnostic_selector_changed");}
  bool diagnostic() const {
    const std::string a="{\"schemaVersion\":1,\"installationId\":\"",b="\",\"previousParentSha256\":\"",c="\",\"purpose\":\"diagnostic\"}\n";
    if(bytes.size()!=a.size()+36+b.size()+64+c.size())return false;
    auto id=bytes.substr(a.size(),36),sha=bytes.substr(a.size()+36+b.size(),64);
    return diagnostic_uuid(id)&&sha.find_first_not_of("0123456789abcdef")==std::string::npos&&bytes==a+id+b+sha+c;
  }
};
uint64_t diagnostic_millis() {
  timespec t{};require(clock_gettime(CLOCK_BOOTTIME,&t)==0&&t.tv_sec>=0,"diagnostic_clock");return uint64_t(t.tv_sec)*1000+uint64_t(t.tv_nsec)/1000000;
}
std::string diagnostic_hash(const std::string& bytes){
  Descriptor alg(socket(AF_ALG,SOCK_SEQPACKET|SOCK_CLOEXEC,0));sockaddr_alg address{};address.salg_family=AF_ALG;memcpy(address.salg_type,"hash",5);memcpy(address.salg_name,"sha256",7);
  require(bind(alg.fd(),reinterpret_cast<sockaddr*>(&address),sizeof(address))==0,"diagnostic_hash");Descriptor stream(accept4(alg.fd(),nullptr,nullptr,SOCK_CLOEXEC));
  require(send(stream.fd(),bytes.data(),bytes.size(),MSG_NOSIGNAL)==ssize_t(bytes.size()),"diagnostic_hash");uint8_t result[32]{};require(read(stream.fd(),result,32)==32,"diagnostic_hash");
  const std::string hex="0123456789abcdef";std::string text;for(auto b:result){text+=hex[b>>4];text+=hex[b&15];}return text;
}
class DiagnosticTree {
  Descriptor root{open("/",O_RDONLY|O_DIRECTORY|O_CLOEXEC)},etc=directory(root.fd(),"etc",false),systemd=directory(etc.fd(),"systemd",false),base=directory(systemd.fd(),"system",false);
  DiagnosticSelection target;bool sealed=false;
  std::array<std::unique_ptr<Descriptor>,5> pins{};
  static bool present(int fd,const std::string& name){struct stat s{};if(!fstatat(fd,name.c_str(),&s,AT_SYMLINK_NOFOLLOW))return true;require(errno==ENOENT,"diagnostic_tree");return false;}
  void compare(int fd,const std::string& n,const std::string& hash,size_t i){auto file=below(fd,n.c_str(),O_RDONLY|O_NONBLOCK);auto s=identify(file.fd());
    require(S_ISREG(s.st_mode)&&s.st_uid==0&&s.st_gid==0&&(s.st_mode&07777)==0400&&s.st_nlink==1&&s.st_size>0&&s.st_size<=65536,"diagnostic_tree_file");
    auto bytes=read_bytes(file.fd(),s.st_size);eof(file.fd());require(diagnostic_hash(bytes)==hash&&same_node(s,locate(fd,n.c_str())),"diagnostic_tree_content");
    if(sealed){if(!pins[i])pins[i]=std::make_unique<Descriptor>(std::move(file));else require(same_node(identify(pins[i]->fd()),s),"diagnostic_tree_changed");}}
 public:
  explicit DiagnosticTree(const DiagnosticSelection& t):target(t){}
  void seal(){sealed=true;check();}
  void check(){rebind_directory(root.fd(),"etc",etc.fd(),false);rebind_directory(etc.fd(),"systemd",systemd.fd(),false);rebind_directory(systemd.fd(),"system",base.fd(),false);
    const auto suffix=target.unit+".d";bool named=present(base.fd(),target.unit);if(!present(base.fd(),suffix)){require(!sealed&&!named,"diagnostic_tree_missing");return;}
    auto dir=directory(base.fd(),suffix.c_str(),false);auto state=identify(dir.fd());require((state.st_mode&07777)==0755||(!sealed&&!named&&(state.st_mode&07777)==0700),"diagnostic_tree_dir");
    const std::array<std::string,3> names={"99-momo-exec-gate.conf","95-momo-diagnostic.conf","90-momo-release.conf"},hashes={target.gate,target.isolation,target.selection};
    std::vector<std::string> expected;for(size_t i=0;i<names.size();i++)if(present(dir.fd(),names[i])){require(i==expected.size(),"diagnostic_tree_order");expected.push_back(names[i]);compare(dir.fd(),names[i],hashes[i],i);}
    if(!named&&!sealed){auto stream=fdopendir(openat(dir.fd(),".",O_DIRECTORY|O_RDONLY|O_CLOEXEC));require(stream,"diagnostic_tree_dir");bool clean=true;unsigned staging=0;for(;;){errno=0;auto* item=readdir(stream);if(!item){clean=clean&&!errno;break;}std::string n=item->d_name;if(n=="."||n==".."||std::find(expected.begin(),expected.end(),n)!=expected.end())continue;const std::string tag=".momo-publish-";if(n.compare(0,tag.size(),tag)||!diagnostic_uuid(n.substr(tag.size()))||++staging>1){clean=false;break;}}closedir(stream);require(clean,"diagnostic_tree_inventory");}
    if(named||sealed){require(named&&expected.size()==3,"diagnostic_tree_missing");inventory(dir.fd(),expected);compare(base.fd(),target.unit,target.fragment,3);}
    if(sealed){if(!pins[4])pins[4]=std::make_unique<Descriptor>(std::move(dir));else require(same_node(state,identify(pins[4]->fd())),"diagnostic_tree_changed");}
  }
};
#include "diagnostic-gate-owner.hh"
class DiagnosticSocket {
  const DiagnosticSelector& selector;
  Descriptor listener;
  std::unique_ptr<Descriptor> worker;
  pid_t worker_pid=0;
  std::string operation,lease_fields;
  uint64_t wall_limit=0,boot_limit=0;
  unsigned sequence=5;DiagnosticSelection target{};std::unique_ptr<DiagnosticTree> tree;std::unique_ptr<DiagnosticGateOwner> gate;std::string observed_exec;
  struct stat published{};
  static constexpr const char* name="/run/momo-fleet-diagnostic/diagnostic-manager.sock";
  static bool digest(const std::string& s){return s.size()==64&&s.find_first_not_of("abcdef0123456789")==std::string::npos;}
  static std::string read_proc(const std::string& path,size_t limit){Descriptor d(open(path.c_str(),O_CLOEXEC|O_RDONLY));std::string s;std::array<char,2048> buf{};for(;;){const auto n=::read(d.fd(),buf.data(),buf.size());require(n>=0&&s.size()+size_t(n)<=limit,"diagnostic_proc");if(!n)return s;s.append(buf.data(),size_t(n));}}
 public:
  explicit DiagnosticSocket(const DiagnosticSelector& selected):selector(selected),listener(socket(AF_UNIX,SOCK_STREAM|SOCK_CLOEXEC|SOCK_NONBLOCK,0)){
    auto run=Descriptor(open("/run",O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC));verify_directory(identify(run.fd()),false);
    require(mkdirat(run.fd(),"momo-fleet-diagnostic",0700)==0||errno==EEXIST,"diagnostic_directory");auto dir=directory(run.fd(),"momo-fleet-diagnostic",true);sockaddr_un un{};un.sun_family=AF_UNIX;std::memcpy(un.sun_path,name,std::strlen(name)+1);
    require(bind(listener.fd(),reinterpret_cast<const sockaddr*>(&un),sizeof(un))==0,"diagnostic_channel_bound");
    published=locate(dir.fd(),"diagnostic-manager.sock");require(S_ISSOCK(published.st_mode)&&published.st_uid==0&&published.st_gid==0&&(published.st_mode&077)==0&&listen(listener.fd(),1)==0,"diagnostic_channel_mode");
  }
  ~DiagnosticSocket(){struct stat s{};if(lstat(name,&s)==0&&same_node(published,s))unlink(name);}
  int fd()const{return listener.fd();}
  void retained(){selector.current();if(tree)tree->check();}
  static void authenticate(pid_t peer,pid_t parent){
    require(peer>1&&parent>1&&getppid()==parent,"diagnostic_owner");
    const auto base="/proc/"+std::to_string(peer)+"/";const auto stat=read_proc(base+"stat",4096);const auto end=stat.rfind(')');require(end!=std::string::npos,"diagnostic_pid");std::istringstream fields(stat.substr(end+2));char status{};int ppid=0;fields>>status>>ppid;require(fields&&ppid==parent,"diagnostic_parent");
    std::string argv="/usr/local/bin/node";argv.push_back('\0');argv+="/opt/openmausbot/fleet/server/fleet-systemd/fleet-owned-worker.ts";argv.push_back('\0');
    require(read_proc(base+"cmdline",512)==argv&&read_proc(base+"cgroup",512)=="0::/system.slice/momo-fleet-parent.service\n","diagnostic_worker");
    std::array<char,512> exe{};const auto n=readlink((base+"exe").c_str(),exe.data(),exe.size());require(n==19&&std::string(exe.data(),size_t(n))=="/usr/local/bin/node","diagnostic_worker_exec");
    auto lock=Descriptor(open("/var/lib/openmausbot/.fleet/host.lock",O_CLOEXEC|O_NOFOLLOW|O_PATH));auto identity=identify(lock.fd());verify_file(identity,0);
    std::istringstream locks(read_proc("/proc/locks",1024*1024));std::string row;bool matched=false;
    while(std::getline(locks,row)){std::istringstream in(row);std::string ord,kind,mode,access,owner,devino,lo,hi,extra;if(!(in>>ord>>kind>>mode>>access>>owner>>devino>>lo>>hi)||in>>extra)continue;
      unsigned maj=0,min=0;unsigned long long ino=0;char tail=0;
      if(kind=="FLOCK"&&mode=="ADVISORY"&&access=="WRITE"&&owner==std::to_string(peer)&&lo=="0"&&hi=="EOF"&&std::sscanf(devino.c_str(),"%x:%x:%llu%c",&maj,&min,&ino,&tail)==3&&maj==major(identity.st_dev)&&min==minor(identity.st_dev)&&ino==identity.st_ino){require(!matched,"diagnostic_duplicate_lock");matched=true;}}
    require(matched,"diagnostic_owner_flock");
  }
  template<class Guard> static std::string checker(const std::string& request, Guard current, size_t limit=1024,int namespace_fd=-1,int session_fd=-1) {
    require(prctl(PR_SET_CHILD_SUBREAPER,1)==0,"diagnostic_reaper");const pid_t owner=getpid();int sockets[2]{};
    require(socketpair(AF_UNIX,SOCK_STREAM|SOCK_CLOEXEC,0,sockets)==0,"diagnostic_checker_pipe");
    Descriptor local(sockets[0]),remote(sockets[1]);
    require(send(local.fd(),request.data(),request.size(),MSG_DONTWAIT|MSG_NOSIGNAL)==ssize_t(request.size())&&shutdown(local.fd(),SHUT_WR)==0,"diagnostic_checker_request");
    current();const pid_t pid=fork();require(pid>=0,"diagnostic_checker_fork");
    if(!pid){
      if(namespace_fd>=0&&syscall(SYS_setns,namespace_fd,CLONE_NEWNET)!=0)_exit(78);
      if(session_fd>=0&&(!session_fd||dup2(session_fd,3)!=3||fcntl(3,F_SETFD,0)))_exit(78);
      if(setpgid(0,0)||prctl(PR_SET_PDEATHSIG,SIGKILL)||getppid()!=owner||dup2(remote.fd(),0)!=0||dup2(remote.fd(),1)!=1||dup2(remote.fd(),2)!=2||syscall(SYS_close_range,session_fd>=0?4U:3U,~0U,0)||chdir("/"))_exit(78);
      char node[]="/usr/local/bin/node",script[]="/opt/openmausbot/fleet/server/fleet-systemd/diagnostic-check.ts",lang[]="LANG=C";
      char* argv[]={node,script,nullptr};char* env[]={lang,nullptr};execve(node,argv,env);_exit(78);
    }
    bool joined=false;int status=0;std::string result;const auto deadline=diagnostic_millis()+55000;
    try{
      remote.finish();require(setpgid(pid,pid)==0||errno==EACCES,"diagnostic_checker_group");
      bool eof_seen=false;
      while(true){
        current();require(diagnostic_millis()<deadline,"diagnostic_checker_timeout");
        if(!eof_seen){pollfd p{local.fd(),POLLIN,0};require(poll(&p,1,25)>=0&&!(p.revents&(POLLNVAL|POLLERR)),"diagnostic_checker_transport");
          if(p.revents){std::array<char,1024> buf{};auto n=recv(local.fd(),buf.data(),buf.size(),MSG_DONTWAIT);require(n>=0&&result.size()+size_t(n)<=limit,"diagnostic_checker_result");if(n)result.append(buf.data(),size_t(n));else eof_seen=true;}}
        if(eof_seen){siginfo_t info{};require(waitid(P_PID,pid,&info,WEXITED|WNOHANG|WNOWAIT)==0,"diagnostic_checker_wait");if(info.si_pid==pid){require(info.si_code==CLD_EXITED&&info.si_status==0,"diagnostic_checker_refused");break;}require(poll(nullptr,0,10)>=0,"diagnostic_checker_wait");}
      }
      current();require(waitpid(pid,&status,0)==pid,"diagnostic_checker_join");joined=true;
      require(WIFEXITED(status)&&!WEXITSTATUS(status),"diagnostic_checker_join");require(waitpid(-1,&status,WNOHANG)<0&&errno==ECHILD,"diagnostic_checker_descendant");current();return result;
    }catch(...){
      if(!joined){kill(-pid,SIGKILL);kill(pid,SIGKILL);}
      for(;;){int w=waitpid(-1,&status,WNOHANG);if(w>0)continue;if(w<0){if(errno==EINTR)continue;require(errno==ECHILD,"diagnostic_checker_join");break;}
        std::istringstream children(read_proc("/proc/thread-self/children",16384));pid_t child=0;while(children>>child){require(child>1&&(kill(child,SIGKILL)==0||errno==ESRCH),"diagnostic_checker_cancel");}
        require(poll(nullptr,0,5)>=0,"diagnostic_checker_join");
      }throw;}
  }
  template<class Guard> void serve(pid_t parent,Manager& manager,Guard manager_current){
    Descriptor conn(accept4(listener.fd(),nullptr,nullptr,SOCK_NONBLOCK|SOCK_CLOEXEC));ucred c{};socklen_t len=sizeof(c);
    require(getsockopt(conn.fd(),SOL_SOCKET,SO_PEERCRED,&c,&len)==0&&len==sizeof(c)&&!c.uid&&!c.gid,"diagnostic_peer");
    if(!worker){worker=std::make_unique<Descriptor>(int(syscall(SYS_pidfd_open,c.pid,0)));worker_pid=c.pid;}
    auto guard=[&](bool reading){pollfd p[]={{3,POLLIN,0},{worker->fd(),POLLIN,0},{conn.fd(),short(POLLIN|POLLRDHUP),0}};
      require(poll(p,3,0)>=0&&!p[0].revents&&!p[1].revents&&!(p[2].revents&~(reading?POLLIN:0))&&c.pid==worker_pid,"diagnostic_authority_lost");
      authenticate(c.pid,parent);selector.current();manager_current();if(tree)tree->check();
      timespec wall{};require(!boot_limit||(clock_gettime(CLOCK_REALTIME,&wall)==0&&uint64_t(wall.tv_sec)*1000+uint64_t(wall.tv_nsec)/1000000<wall_limit&&diagnostic_millis()<boot_limit),"diagnostic_lease_expired");};
    guard(true);const auto deadline=diagnostic_millis()+1200;std::string frame;
    while(frame.find('\n')==std::string::npos){guard(true);require(diagnostic_millis()<deadline,"diagnostic_frame_timeout");pollfd p{conn.fd(),POLLIN,0};require(poll(&p,1,25)>=0,"diagnostic_poll");if(p.revents){std::array<char,221> buf{};auto n=recv(conn.fd(),buf.data(),buf.size(),MSG_DONTWAIT);require(n>0&&frame.size()+size_t(n)<=220,"diagnostic_frame");frame.append(buf.data(),size_t(n));}}
    if(operation.empty()){
      std::istringstream request(frame);std::string version,id,observation;require(bool(request>>version>>id>>observation)&&diagnostic_uuid(id)&&digest(observation)&&frame=="L1 "+id+" "+observation+"\n","diagnostic_lease_request");operation=id;
      const auto current=[&]{guard(false);};auto answer=checker("lease "+id+" "+std::to_string(c.pid)+" "+observation+"\n",current,16384);
      const auto nl=answer.find('\n');require(nl<300&&answer.size()>nl+2&&answer.back()=='\n'&&answer[nl+1]=='{',"diagnostic_lease_response");lease_fields=answer.substr(0,nl);
      std::istringstream fields(lease_fields);std::string grant,seed,token;require(bool(fields>>wall_limit>>boot_limit>>grant>>seed>>token)&&wall_limit&&boot_limit&&digest(grant)&&digest(seed)&&digest(token)&&lease_fields==std::to_string(wall_limit)+" "+std::to_string(boot_limit)+" "+grant+" "+seed+" "+token,"diagnostic_lease_response");
      auto reply="L1 "+answer.substr(nl+1);current();require(send(conn.fd(),reply.data(),reply.size(),MSG_DONTWAIT|MSG_NOSIGNAL)==ssize_t(reply.size()),"diagnostic_lease_delivery");current();return;
    }
    DiagnosticPacket packet{};std::istringstream in(frame);std::string v;require(bool(in>>v>>packet.child>>packet.sequence>>packet.effect>>packet.publication)&&diagnostic_uuid(packet.child)&&digest(packet.effect)&&digest(packet.publication)&&packet.sequence==sequence&&(operation.empty()||operation==packet.child)&&frame=="D1 "+packet.child+" "+std::to_string(sequence)+" "+packet.effect+" "+packet.publication+"\n","diagnostic_frame");
    operation=packet.child;auto rootfd=Descriptor(open("/",O_DIRECTORY|O_RDONLY|O_CLOEXEC));auto var=directory(rootfd.fd(),"var",false),lib=directory(var.fd(),"lib",false),home=directory(lib.fd(),"openmausbot",false),fleet=directory(home.fd(),".fleet",true),jobs=directory(fleet.fd(),"jobs",true);auto initial=below(jobs.fd(),(operation+".json").c_str(),O_RDONLY|O_NONBLOCK);const auto job_file=identify(initial.fd());require(job_file.st_size>0&&job_file.st_size<=(8<<20),"diagnostic_job_bytes");verify_file(job_file,size_t(job_file.st_size));require(diagnostic_hash(read_bytes(initial.fd(),size_t(job_file.st_size)))==packet.publication,"diagnostic_job_hash");eof(initial.fd());
    const auto journal=[&]{rebind_directory(fleet.fd(),"jobs",jobs.fd(),true);const auto state=locate(jobs.fd(),(operation+".json").c_str());require(same_node(state,job_file)&&state.st_size==job_file.st_size&&state.st_ctim.tv_sec==job_file.st_ctim.tv_sec&&state.st_ctim.tv_nsec==job_file.st_ctim.tv_nsec,"diagnostic_job_changed");};
    const auto current=[&]{guard(false);journal();};current();
    const auto args=" "+operation+" "+std::to_string(c.pid)+" "+std::to_string(sequence)+" "+packet.effect+" "+packet.publication+" "+lease_fields;
    std::string result;
    if(sequence==5){result=checker("network"+args+"\n",current);}
    else if(sequence==7){auto selection=checker("check"+args+"\n",current);std::istringstream parsed(selection);std::string extra;
      require(bool(parsed>>target.unit>>target.scope>>target.fragment>>target.selection>>target.isolation>>target.gate>>target.archive>>target.version>>target.slug>>target.expires)&&!(parsed>>extra)&&diagnostic_uuid(operation)&&target.slug.size()>=2&&target.slug.size()<=31&&target.slug.find_first_not_of("abcdefghijklmnopqrstuvwxyz0123456789-")==std::string::npos&&target.unit=="openmausbot@"+target.slug+".service"&&target.expires==wall_limit&&digest(target.scope)&&digest(target.fragment)&&digest(target.selection)&&digest(target.isolation)&&digest(target.gate)&&digest(target.archive),"diagnostic_selection");
      current();manager.diagnostic_select(target);tree=std::make_unique<DiagnosticTree>(target);current();require(checker("publish"+args+"\n",current)==selection,"diagnostic_publication");tree->seal();current();manager.diagnostic_reload(current);current();manager.diagnostic_inactive();
      auto evidence=manager.diagnostic_configured_evidence();current();result=checker("configured"+args+" @ "+evidence+" "+std::to_string(diagnostic_millis()*1000)+"\n",current);
    }else if(sequence==9){GatePins pins;auto raw=checker("before"+args+"\n",current);std::istringstream values(raw);std::string extra;require(bool(values>>pins.uid>>pins.port>>pins.dev>>pins.ino>>pins.gate_dev>>pins.gate_ino>>pins.node_dev>>pins.node_ino>>pins.origin>>pins.boot>>pins.owner>>pins.loader)&&!(values>>extra)&&pins.uid>=1000&&pins.port>=1024&&pins.port<=65534&&pins.dev&&pins.ino&&pins.node_ino&&pins.gate_ino&&diagnostic_uuid(pins.boot)&&digest(pins.owner)&&digest(pins.loader),"diagnostic_gate_pins");
      gate=std::make_unique<DiagnosticGateOwner>(target,pins,operation);observed_exec=gate->release(manager,packet,boot_limit,current);current();auto live=[&]{current();gate->live();};result=checker("started"+args+" @ "+observed_exec+"\n",live);
    }else if(sequence==11){require(gate!=nullptr,"diagnostic_gate_absent");auto live=[&]{guard(true);gate->live();const auto state=manager.diagnostic_started();require(!state.empty(),"diagnostic_manager_lost");};
      const auto host=checker("check"+args+"\n",current);require(!host.empty(),"diagnostic_host_scope");auto ns=Descriptor(open(("/run/netns/momo-diagnostic-"+target.slug).c_str(),O_RDONLY|O_CLOEXEC|O_NOFOLLOW));
      struct statfs fs{};require(fstatfs(ns.fd(),&fs)==0&&fs.f_type==NSFS_MAGIC,"diagnostic_probe_namespace");const auto proof=gate->proof();require(identify(ns.fd()).st_dev==proof.dev&&identify(ns.fd()).st_ino==proof.ino,"diagnostic_probe_namespace");
      live();result=checker("probe"+args+" @ "+observed_exec+"\n",live,1024,ns.fd(),conn.fd());
    }else throw Refusal{"diagnostic_stage_unavailable"};
    require(result.size()==65&&result.back()=='\n'&&digest(result.substr(0,64)),"diagnostic_receipt");
    const auto joined=[&]{if(sequence!=11){current();return;}guard(false);gate->live();manager.diagnostic_started();};
    const auto reply="D1 "+result;joined();require(send(conn.fd(),reply.data(),reply.size(),MSG_DONTWAIT|MSG_NOSIGNAL)==ssize_t(reply.size()),"diagnostic_reply");joined();sequence+=2;
  }
};
