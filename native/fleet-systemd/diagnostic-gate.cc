#include "diagnostic-wire.hh"
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <sys/syscall.h>
#include <cerrno>
#include <cstdio>
#include <dirent.h>
#include <cstdlib>
#include <cstring>

namespace {
constexpr int channel=3;
constexpr char node[]="/opt/momo/releases/0.1.174-80a5e837d877a522f9ec3f4d29ae95a8b9df0db4ec0bb3c362ee1f9d2d5dc6a2/runtime/node";
constexpr char cli[]="/opt/momo/releases/0.1.174-80a5e837d877a522f9ec3f4d29ae95a8b9df0db4ec0bb3c362ee1f9d2d5dc6a2/payload/node_modules/momobot/cli.js";
void need(bool ok){if(!ok)_exit(78);}
const char* env(const char* name){auto s=getenv(name);need(s&&*s&&strlen(s)<512);return s;}
bool same(const char* a,const char* b){return strcmp(a,b)==0;}
bool slug(const char* s){size_t n=strlen(s);return n>=2&&n<=31&&*s>='a'&&*s<='z'&&strspn(s,"abcdefghijklmnopqrstuvwxyz0123456789-")==n;}
void descriptors(){DIR* dir=opendir("/proc/self/fd");need(dir);const int scan=dirfd(dir);for(;;){errno=0;auto* e=readdir(dir);if(!e){need(!errno);break;}if(e->d_name[0]=='.')continue;char* end=nullptr;long fd=strtol(e->d_name,&end,10);need(end&&!*end&&((fd>=0&&fd<=3)||fd==scan));}need(closedir(dir)==0);struct stat channel_stat{};need(!fstat(channel,&channel_stat));for(int fd=0;fd<3;fd++){struct stat s{};need(!fstat(fd,&s)&&(s.st_dev!=channel_stat.st_dev||s.st_ino!=channel_stat.st_ino));}}
void setio(){int fd=open("/dev/null",O_RDWR|O_NOFOLLOW|O_CLOEXEC);need(fd>3);struct stat s{};need(!fstat(fd,&s)&&S_ISCHR(s.st_mode)&&s.st_rdev==makedev(1,3));for(int i=0;i<3;++i)need(dup2(fd,i)==i);need(!close(fd));}
}
int main(int argc,char**argv){
 need(prctl(PR_SET_DUMPABLE,0)==0&&prctl(PR_GET_NO_NEW_PRIVS,0,0,0,0)==1&&getuid()==geteuid()&&getgid()==getegid()&&getuid()>=1000&&getuid()==getgid());
 need(argc==2&&slug(argv[1])&&same(env("MOMO_WORKSPACE_SLUG"),argv[1]));char self[32]{};snprintf(self,sizeof(self),"%u",unsigned(getpid()));need(same(env("LISTEN_PID"),self)&&same(env("LISTEN_FDS"),"1")&&same(env("LISTEN_FDNAMES"),"momo-launch-v1"));
 descriptors();need(launch_wire::setup(channel));setio();ucred owner{};socklen_t len=sizeof(owner);need(!getsockopt(channel,SOL_SOCKET,SO_PEERCRED,&owner,&len)&&len==sizeof(owner)&&owner.uid==0&&owner.gid==0&&owner.pid>1);
 const char* port=env("OMB_PORT"),*origin=env("OMB_PUBLIC_URL"),*data=env("OMB_DATA_DIR");char path[160]{};snprintf(path,sizeof(path),"/var/lib/openmausbot/%s/.openmausbot",argv[1]);need(same(data,path)&&same(origin,env("MOMO_PUBLIC_ORIGIN"))&&strncmp(origin,"https://",8)==0&&strlen(port)<=5&&strspn(port,"0123456789")==strlen(port)&&*port!='0'&&atoi(port)>=1024&&atoi(port)<=65534);
 const char* keys[]={"HOME","PATH","INVOCATION_ID","OMB_PORT","OMB_WEBHOOK_PORT","OMB_DATA_DIR","OMB_PUBLIC_URL","MOMO_PLATFORM_ORIGIN","MOMO_WORKSPACE_SLUG","MOMO_WORKSPACE_MEMBERSHIP","MOMO_PUBLIC_ORIGIN","MOMO_WORKSPACE_ID","MOMO_RUNTIME_BINDING_ID","MOMO_RUNTIME_TOKEN_FILE","MOMO_FLEET_HEALTH_FILE"};char values[15][560]{};char* environment[16]{};for(size_t i=0;i<15;++i){int n=snprintf(values[i],sizeof(values[i]),"%s=%s",keys[i],env(keys[i]));need(n>0&&static_cast<size_t>(n)<sizeof(values[i]));environment[i]=values[i];}
 const char* args[]={node,cli,"serve","--port",port,"--data-dir",data,"--public-url",origin,"--label",argv[1],"--no-pair",nullptr};int executable=open(node,O_RDONLY|O_CLOEXEC|O_NOFOLLOW);struct stat s{};need(executable>3&&fstat(executable,&s)==0&&S_ISREG(s.st_mode)&&s.st_uid==0&&s.st_gid==0&&(s.st_mode&07777)==0755&&s.st_nlink==1);
 need(launch_wire::send_frame(channel,launch_wire::ready()));launch_wire::Frame f{};need(launch_wire::receive(channel,f,owner,12000)&&launch_wire::valid(f,1)&&launch_wire::now()<f.expires_boot_ns);f.phase=2;need(launch_wire::send_frame(channel,f));launch_wire::Frame release{};f.phase=3;need(launch_wire::receive(channel,release,owner,12000)&&memcmp(&release,&f,sizeof(f))==0);pollfd p{channel,POLLIN,0};need(poll(&p,1,0)==0&&launch_wire::now()<f.expires_boot_ns);
 syscall(SYS_execveat,executable,"",args,environment,AT_EMPTY_PATH);_exit(78);
}
