#pragma once
#include <sys/socket.h>
#include <sys/types.h>
#include <time.h>
#include <fcntl.h>
#include <poll.h>
#include <stdint.h>
#include <string.h>
#include <unistd.h>

namespace launch_wire {
struct Frame { uint8_t magic[4],phase,padding[3],challenge[32]; uint64_t expires_boot_ns; };
static_assert(sizeof(Frame)==48 && __BYTE_ORDER__==__ORDER_LITTLE_ENDIAN__);
inline bool valid(const Frame& f,uint8_t phase){uint8_t nonzero=0;for(auto x:f.challenge)nonzero|=x;return !memcmp(f.magic,"MLG1",4)&&f.phase==phase&&!f.padding[0]&&!f.padding[1]&&!f.padding[2]&&nonzero&&f.expires_boot_ns;}
inline uint64_t now(){timespec t{};if(clock_gettime(CLOCK_BOOTTIME,&t)||t.tv_sec<0)return UINT64_MAX;return uint64_t(t.tv_sec)*1000000000ULL+uint64_t(t.tv_nsec);}
inline bool setup(int fd){int yes=1,type=0; socklen_t n=sizeof(type);return getsockopt(fd,SOL_SOCKET,SO_TYPE,&type,&n)==0&&n==sizeof(type)&&type==SOCK_SEQPACKET&&setsockopt(fd,SOL_SOCKET,SO_PASSCRED,&yes,sizeof(yes))==0&&fcntl(fd,F_SETFD,FD_CLOEXEC)==0;}
inline Frame ready(){Frame f{};memcpy(f.magic,"MLG1",4);return f;}
inline bool receive(int fd,Frame& f,const ucred& peer,int timeout){pollfd p{fd,POLLIN,0};if(poll(&p,1,timeout)!=1||p.revents!=POLLIN)return false;alignas(cmsghdr) unsigned char control[CMSG_SPACE(sizeof(ucred))+CMSG_SPACE(253*sizeof(int))]{};iovec iov{&f,sizeof(f)};msghdr m{};m.msg_iov=&iov;m.msg_iovlen=1;m.msg_control=control;m.msg_controllen=sizeof(control);ssize_t got=recvmsg(fd,&m,MSG_CMSG_CLOEXEC|MSG_DONTWAIT);bool valid_message=got==ssize_t(sizeof(f))&&!(m.msg_flags&(MSG_TRUNC|MSG_CTRUNC));unsigned credentials=0;for(auto* h=CMSG_FIRSTHDR(&m);h;h=CMSG_NXTHDR(&m,h)){if(h->cmsg_level==SOL_SOCKET&&h->cmsg_type==SCM_CREDENTIALS&&h->cmsg_len==CMSG_LEN(sizeof(ucred))){ucred c{};memcpy(&c,CMSG_DATA(h),sizeof(c));valid_message&=c.pid==peer.pid&&c.uid==peer.uid&&c.gid==peer.gid;++credentials;}else{valid_message=false;if(h->cmsg_level==SOL_SOCKET&&h->cmsg_type==SCM_RIGHTS&&h->cmsg_len>=CMSG_LEN(0)){for(size_t i=0;i<(h->cmsg_len-CMSG_LEN(0))/sizeof(int);i++){int d=-1;memcpy(&d,CMSG_DATA(h)+i*sizeof(int),sizeof(d));if(d>=0)close(d);}}}}return valid_message&&credentials==1;}
inline bool send_frame(int fd,const Frame& f){return send(fd,&f,sizeof(f),MSG_NOSIGNAL|MSG_DONTWAIT)==ssize_t(sizeof(f));}
}
