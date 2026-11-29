import { EventEmitter } from "node:events";
import { constants } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";
import { renderFleetRecoveryAssets } from "./fleet-recovery-assets.ts";
import { verifyFleetRecoveryPrivateAssets } from "./fleet-recovery-private-assets.ts";
import { initialConfig } from "./fleet.ts";
import { heldRecoveryFixture } from "./testing/fleet-held-recovery-fixture.ts";

const fake = vi.hoisted(() => ({ open:vi.fn(), close:vi.fn(), lstat:vi.fn(), fstat:vi.fn(), read:vi.fn(), readFile:vi.fn(), entries:vi.fn(), link:vi.fn(), mutate:vi.fn(), spawn:vi.fn() }));
vi.mock("node:fs", async original => ({...await original<typeof import("node:fs")>(), openSync:fake.open, closeSync:fake.close,lstatSync:fake.lstat,fstatSync:fake.fstat,
  readSync:fake.read,readFileSync:fake.readFile,readdirSync:fake.entries,readlinkSync:fake.link,fchownSync:fake.mutate, fchmodSync:fake.mutate, mkdirSync:fake.mutate, writeSync:fake.mutate, ftruncateSync:fake.mutate,fsyncSync:fake.mutate}));
vi.mock("node:child_process", async original => ({...await original<typeof import("node:child_process")>(),spawn:fake.spawn}));
vi.mock("./fleet-provision-assets.ts", async original => ({...await original<typeof import("./fleet-provision-assets.ts")>(),fleetProvisionRootDirectory:vi.fn(async () => {})}));
afterEach(() => {vi.restoreAllMocks();vi.clearAllMocks();});

it.each(["exact", "old token", "open site", "missing account", "wrong owner", "listener", "loaded unit", "changed name", "missing directory"])("verifies completed private assets without any mutation: %s", async scenario => {
  const f=heldRecoveryFixture(), {next}=renderFleetRecoveryAssets(f), {home,dataDir,uid,unixUser,port}=f.reservation;
  const etc="/etc/openmausbot", staged=etc+"/prepared/alpha", instances=etc+"/instances", conf="/etc/systemd/system", mask=conf+"/openmausbot@.service";
  const healthToken="momo_fleet_health_"+Buffer.alloc(32,3).toString("base64url")+"\n";
  type File = {path:string;mode:number;dir:boolean;owner:number;value?:Buffer;ino:bigint};
  const files=new Map<string,File>(), handles=new Map<number,File>(); let closed=0;
  const add=(path:string,mode:number,dir:boolean,owner=0,value?:string) => files.set(path,{path,mode,dir,owner,value:value===undefined ? undefined : Buffer.from(value),ino:BigInt(files.size+1)});
  for (const d of ["/var/lib/openmausbot","/etc/caddy","/etc/caddy/omb.d",conf]) add(d,0o755,true);
  for (const d of [instances,etc+"/prepared",staged]) add(d,0o700,true);
  for (const d of [home,dataDir,home+"/.momo"]) add(d,0o700,true,uid);
  add(staged+"/unit.service",0o400,false,0,next.unit);add(staged+"/90-momo-release.conf",0o400,false,0,next.selection);
  add(instances+"/alpha.env",0o600,false,0,next.environment);add("/etc/caddy/omb.d/alpha.caddy",0o644,false,0,scenario==="open site" ? "reverse_proxy localhost:9130" : next.site);
  add(instances+"/alpha.health-token",0o400,false,0,healthToken);add(home+"/.momo/runtime-token",0o600,false,uid,scenario==="old token" ? "old" : next.runtimeToken);
  add(dataDir+"/config.json",0o600,false,scenario==="wrong owner" ? 0 : uid,initialConfig({admins:[],members:[]}));
  add(home+"/.momo/fleet-health.json",0o600,false,uid,JSON.stringify({...next.healthIdentity,token:healthToken.slice(0,-1)})+"\n"); add(mask,0o777,false);
  if(scenario==="missing directory") files.delete(dataDir);
  const stat=(n:File) => ({isDirectory:()=>n.dir,isFile:()=>!n.dir,isSymbolicLink:()=>n.path===mask,uid:BigInt(n.owner),gid:BigInt(n.owner),
    mode:BigInt(n.mode),nlink:1n,size:BigInt(n.value?.length??0),ino:n.ino,dev:1n,mtimeNs:2n,ctimeNs:3n});
  let maskQueries=0;
  fake.lstat.mockImplementation((p:string) => {const n=files.get(p); if(!n)throw Object.assign(Error("absent"),{code:"ENOENT"}); const result=stat(n);
    if(scenario==="changed name" && maskQueries===2 && p.endsWith("runtime-token")) result.ino++; return result;});
  fake.open.mockImplementation((p:string,flags:number) => {expect(flags & (constants.O_RDWR|constants.O_WRONLY|constants.O_CREAT|constants.O_TRUNC)).toBe(0);
    const fd=1000+handles.size;handles.set(fd,files.get(p)!);return fd;});fake.fstat.mockImplementation((fd:number)=>stat(handles.get(fd)!));
  fake.read.mockImplementation((fd:number,buffer:Buffer)=>handles.get(fd)!.value!.copy(buffer));fake.close.mockImplementation(()=>{closed++;});
  fake.link.mockImplementation((p:string) => {expect(p).toBe(mask);return "/dev/null";});
  fake.entries.mockImplementation((p:string) => {if(p==="/proc")return [];expect(p).toBe(staged);return ["90-momo-release.conf","unit.service"];});
  const passwd=`${unixUser}:x:${uid}:${uid}::${home}:/usr/sbin/nologin\n`,group=`${unixUser}:x:${uid}:\n`;
  fake.readFile.mockImplementation((p:string) => {if(p==="/proc/self/mountinfo")return ""; if(["/proc/net/tcp","/proc/net/tcp6"].includes(p))return " sl local_address\n"+(scenario==="listener" ? `0: 0100007F:${port.toString(16).toUpperCase()} 00000000:0000 0A\n` : "");
    if(p==="/etc/passwd")return scenario==="missing account" ? "" : passwd; if(p==="/etc/group")return group;throw Error(p);});
  fake.spawn.mockImplementation((program:string,args:string[]) => {let reply:string,code=0;
    if(program==="/usr/bin/busctl")reply=JSON.stringify({type:"as",data:[conf]});
    else if(program==="/usr/bin/python3"){maskQueries++;reply=scenario==="loaded unit" ? "" : "org.freedesktop.systemd1.NoSuchUnit\n";}
    else {expect(program).toBe("/usr/bin/getent"); const entries:Record<string,string>={group,passwd,gshadow:`${unixUser}:!::\n`,initgroups:`${unixUser} ${uid}\n`,shadow:`${unixUser}:!:20000:0:99999:7:::\n`};reply=entries[args[0]!]!;
      if(scenario==="missing account" && args[0]==="passwd"){code=2;reply="";}}
    const child=Object.assign(new EventEmitter(),{stdout:new PassThrough()});queueMicrotask(()=>{child.stdout.end(reply);child.emit("close",code);});return child;});
  vi.spyOn(process,"platform","get").mockReturnValue("linux");vi.spyOn(process,"geteuid").mockReturnValue(0);vi.spyOn(process,"getegid").mockReturnValue(0);
  const result=verifyFleetRecoveryPrivateAssets({...f,signal:new AbortController().signal,check:vi.fn()});
  if(scenario==="exact")await expect(result).resolves.toBeUndefined();else await expect(result).rejects.toThrow();
  expect(closed).toBe(handles.size);expect(fake.mutate).not.toHaveBeenCalled();
});
