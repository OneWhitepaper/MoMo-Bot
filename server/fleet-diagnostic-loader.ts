import {createHash} from 'node:crypto';
import {lstatSync,realpathSync,readdirSync} from 'node:fs';
import {dirname,basename} from 'node:path';
import {readFleetProvisionRootFile,sameFleetProvisionFile} from './fleet-provision-assets.ts';
import {evidenceDigest} from './fleet-diagnostic-evidence.ts';
const sonames=['ld-linux-aarch64.so.1','libc.so.6','libdl.so.2','libgcc_s.so.1','libm.so.6','libpthread.so.0','libstdc++.so.6'];
const fail=():never=>{throw Error('diagnostic_host_loader_unqualified');};
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
export function diagnosticCachePaths(bytes:Buffer){
 if(bytes.length<48||bytes.subarray(0,20).toString('latin1')!=='glibc-ld.so.cache1.1'||bytes[28]!==2)fail();
 const count=bytes.readUInt32LE(20),start=48+24*count,end=start+bytes.readUInt32LE(24);if(count>65536||end>bytes.length)fail();
 const string=(offset:number)=>{if(offset<start||offset>=end)fail();const nul=bytes.indexOf(0,offset);if(nul<offset||nul>=end||nul-offset>4096)fail();return bytes.subarray(offset,nul).toString('latin1');};
 const paths=new Map<string,string[]>();for(let i=0;i<count;i++){const pos=48+24*i,name=string(bytes.readUInt32LE(pos+4));if(!sonames.includes(name))continue;
 const path=string(bytes.readUInt32LE(pos+8));if(bytes.readUInt32LE(pos)!==0x0a03||bytes.readBigUInt64LE(pos+16)!==0n||!['/lib/aarch64-linux-gnu/','/usr/lib/aarch64-linux-gnu/','/lib/'].some(prefix=>path===prefix+name))fail();const rows=paths.get(name);if(rows)rows.push(path);else paths.set(name,[path]);}
 if(paths.size!==sonames.length)fail();return paths;
}
export async function measureDiagnosticCacheAliases(candidates:readonly string[],path:string,expectedHash:string,current:()=>void){
 if(!candidates.length||realpathSync(path)!==path)fail();
 const pinned=lstatSync(path,{bigint:true});
 const rebind=(candidate:string)=>{if(realpathSync(candidate)!==path||!sameFleetProvisionFile(pinned,lstatSync(path,{bigint:true})))fail();};
 for(const candidate of candidates){current();rebind(candidate);const bytes=await readFleetProvisionRootFile(path,32<<20,[0o644n,0o755n]);rebind(candidate);if(sha(bytes)!==expectedHash)fail();current();}
 for(const candidate of candidates)rebind(candidate);current();
}
export async function diagnosticLoader(release:string,current:()=>void){
 const record=await readFleetProvisionRootFile('/etc/momo-fleet-bootstrap/diagnostic-loader/'+release+'.json',8192,[0o400n]);current();
 const pin=JSON.parse(record.toString());if(pin.version!==1||pin.archive!==release||!Array.isArray(pin.libraries)||pin.libraries.length!==sonames.length)fail();
 const absent=(path:string)=>{try{lstatSync(path);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return;throw e;}fail();};absent('/etc/ld.so.preload');
 const cacheBytes=await readFleetProvisionRootFile('/etc/ld.so.cache',4<<20,[0o644n]),cache=sha(cacheBytes),paths=diagnosticCachePaths(cacheBytes);current();if(cache!==pin.cache)fail();
 const libraries=[];for(const [i,n] of sonames.entries()){
   const entry=pin.libraries[i],path=realpathSync('/usr/lib/aarch64-linux-gnu/'+n);if(!entry||entry.name!==n||entry.path!==path||dirname(path)!=='/usr/lib/aarch64-linux-gnu'||! /^[a-zA-Z0-9+_.-]+$/u.test(basename(path)))fail();
   await measureDiagnosticCacheAliases(paths.get(n)!,path,entry.sha256,current);libraries.push({name:n,path,sha256:entry.sha256});
 }
 if(realpathSync('/lib/ld-linux-aarch64.so.1')!==libraries[0]!.path)fail();
 for(const base of ['/usr/lib/aarch64-linux-gnu','/usr/lib']){const names=readdirSync(base);if(names.includes('glibc-hwcaps')&&readdirSync(base+'/glibc-hwcaps').length)fail();}
 if(!cacheBytes.equals(await readFleetProvisionRootFile('/etc/ld.so.cache',4<<20,[0o644n])))fail();current();
 const measured={version:1,archive:release,cache,libraries};if(!record.equals(Buffer.from(JSON.stringify(measured)+'\n')))fail();return evidenceDigest(measured);
}
