import { constants,openSync,fsyncSync,fstatSync,lstatSync,readFileSync,writeFileSync,closeSync,mkdirSync,readdirSync,fchmodSync,linkSync,unlinkSync,readlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { deriveDiagnosticFragment,diagnosticDropIns } from './fleet-diagnostic-fragment.ts';
import { namespaceName } from './fleet-diagnostic-network.ts';

type R=Parameters<typeof namespaceName>[0];
type F=ReturnType<typeof deriveDiagnosticFragment>;
const fail=():never=>{throw Error('diagnostic_publication_conflict');};
const directory=constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW;
function absent(path:string){try{lstatSync(path);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return;throw e;}fail();}
export function bindDiagnosticPublication(parent:string,uid:number,r:R,f:F){
 namespaceName(r);
 const root=openSync(parent,directory),base=`${parent}/openmausbot@${r.slug}.service`,drop=base+'.d',mask=`${parent}/openmausbot@.service`;
 const paths=diagnosticDropIns.map(name=>`${drop}/${name}`),bytes=[f.selection,f.isolation,f.gate];
 const anchor=(fd:number,path:string,mode?:number)=>{const a=fstatSync(fd),b=lstatSync(path);if(!a.isDirectory()||a.dev!==b.dev||a.ino!==b.ino||a.uid!==uid||(uid===0&&a.gid!==0)||(a.mode&0o7022)!==0||mode!==undefined&&(a.mode&0o7777)!==mode)fail();};
 function masked(){anchor(root,parent);const m=lstatSync(mask);if(!m.isSymbolicLink()||m.uid!==uid||(uid===0&&m.gid!==0)||readlinkSync(mask)!=='/dev/null')fail();}
 function verify(path:string,content:string){const fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);try{const before=fstatSync(fd,{bigint:true});if(!before.isFile()||before.uid!==BigInt(uid)||(uid===0&&before.gid!==0n)||before.nlink!==1n||(before.mode&0o7777n)!==0o400n||before.size!==BigInt(Buffer.byteLength(content))||!readFileSync(fd).equals(Buffer.from(content)))fail();const after=lstatSync(path,{bigint:true});if(before.dev!==after.dev||before.ino!==after.ino||before.ctimeNs!==after.ctimeNs)fail();}finally{closeSync(fd);}}
 function verifyDropIns(dir:number){anchor(dir,drop,0o755);if(!same(readdirSync(drop).sort(),diagnosticDropIns))fail();paths.forEach((file,i)=>verify(file,bytes[i]!));anchor(dir,drop,0o755);}
 function atomicFile(path:string,body:string,dir:number,dirPath:string,current:()=>void){const temp=`${dirPath}/.momo-publish-${randomUUID()}`,fd=openSync(temp,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o400);try{try{writeFileSync(fd,body);fchmodSync(fd,0o400);fsyncSync(fd);}finally{closeSync(fd);}current();anchor(dir,dirPath);linkSync(temp,path);}finally{unlinkSync(temp);}fsyncSync(dir);verify(path,body);}
 function read(){masked();const dir=openSync(drop,directory);try{verifyDropIns(dir);verify(base,f.unit);verifyDropIns(dir);masked();}finally{closeSync(dir);}}
 return {read,close:()=>closeSync(root),publish(current:()=>void){masked();current();absent(base);mkdirSync(drop,{mode:0o755});const dir=openSync(drop,directory);try{fchmodSync(dir,0o755);fsyncSync(root);const stillMasked=()=>{current();masked();absent(base);anchor(dir,drop,0o755);};for(const i of [2,1,0]){stillMasked();atomicFile(paths[i]!,bytes[i]!,dir,drop,stillMasked);}stillMasked();verifyDropIns(dir);atomicFile(base,f.unit,root,parent,()=>{stillMasked();verifyDropIns(dir);});read();current();}finally{closeSync(dir);}}};
}
