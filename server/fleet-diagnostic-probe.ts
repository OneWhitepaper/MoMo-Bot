import {parseFleetDiagnosticHealthToken} from './fleet-recovery-private-assets.ts';
import {ownDiagnosticSocket} from './fleet-diagnostic-join.ts';
import { Socket } from 'node:net';
import { isDeepStrictEqual } from 'node:util';
import { readFleetProvisionRootFile } from './fleet-provision-assets.ts';
type FleetHealth={workspaceId:string;workspaceSlug:string;bindingId:string;release:{version:string;sourceCommit:string;buildId:string;artifactSha256:string}};
const fail=():never=>{throw Error('diagnostic_probe_unavailable');};
type Connection={address:string;port:number;peer:string;peerPort:number};
export async function openDiagnosticConnection(input:{port:number;identity:FleetHealth;signal:AbortSignal;check:()=>void;prove:(c:Connection)=>Promise<object>}) {
  const {port,identity,signal,check,prove}=input,slug=identity.workspaceSlug;if(!/^[a-z][a-z0-9-]{1,30}$/u.test(slug)||!Number.isSafeInteger(port)||port<1024||port>65534)fail();
  const current=()=>{check();signal.throwIfAborted();};current();
  const socket=new Socket(),owner=ownDiagnosticSocket(socket,signal,current,5000);let used=false,held:object|undefined;
  const close=owner.close;
  const inspect=async()=>{owner.check();if(socket.destroyed||socket.localAddress!=='127.0.0.1'||socket.remoteAddress!=='127.0.0.1'||socket.remotePort!==port||!socket.localPort)return fail();
    const result=await prove({address:socket.localAddress,port:socket.localPort,peer:socket.remoteAddress,peerPort:port});owner.check();if(socket.destroyed||(held&&!isDeepStrictEqual(held,result)))return fail();held=result;return structuredClone(result);};
  try{
    await new Promise<void>((resolve,reject)=>{socket.once('connect',resolve);socket.once('error',reject);socket.once('close',()=>reject(Error('diagnostic_closed')));socket.connect({host:'127.0.0.1',port,family:4});});
    return {proof:inspect,check:()=>{owner.check();if(socket.destroyed||socket.readableEnded||!socket.writable)fail();},close,getIdentity:async()=>{
      if(used||!held)fail();used=true;current();
      const secret=await readFleetProvisionRootFile(`/etc/openmausbot/instances/${slug}.health-token`,62,[0o400n]);
      try{
        const token=parseFleetDiagnosticHealthToken(secret);
        await inspect();const request=`GET /api/health HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAccept: application/json\r\nAuthorization: Bearer ${token.slice(0,-1)}\r\nConnection: keep-alive\r\n\r\n`;await writeDiagnosticRequest(socket,request,identity,owner.check);await inspect();
      }finally{secret.fill(0);}
    }};
  }catch(error){try{await close();}catch{}throw error;}
}
export async function writeDiagnosticRequest(socket:Socket,request:string,identity:FleetHealth,current:()=>void){
 current();if(socket.destroyed||socket.readableEnded||!socket.writable)fail();socket.write(request);await readIdentity(socket,identity);current();
}
function readIdentity(socket:Socket,identity:FleetHealth){
  return new Promise<void>((resolve,reject)=>{let chunks=Buffer.alloc(0);const clean=()=>{socket.off('data',received);socket.off('error',bad);socket.off('close',bad);socket.off('end',bad);};const bad=()=>{clean();reject(Error('diagnostic_response'));};
    const received=(chunk:Buffer)=>{try{
      if(chunks.length+chunk.length>8192)return bad();chunks=Buffer.concat([chunks,chunk]);const at=chunks.indexOf('\r\n\r\n');if(at===-1){if(chunks.length>4096)bad();return;}
      const [status,...lines]=chunks.subarray(0,at).toString('latin1').split('\r\n');if(at>4096||status!=='HTTP/1.1 200 OK')return bad();const headers=new Map<string,string>();
      for(const line of lines){const m=/^([A-Za-z0-9-]+): ([\x20-\x7E]*)$/u.exec(line);if(!m||headers.has(m[1]!.toLowerCase()))return bad();headers.set(m[1]!.toLowerCase(),m[2]!);}
      if(!/^application\/json(?:; charset=utf-8)?$/iu.test(headers.get('content-type')??'')||headers.get('cache-control')!=='no-store'||headers.has('content-encoding'))return bad();
      let body=chunks.subarray(at+4);const transfer=headers.get('transfer-encoding');
      if(transfer===undefined){const raw=headers.get('content-length');if(!raw||! /^[1-9][0-9]{0,3}$/u.test(raw))return bad();const length=Number(raw);if(length>4096||body.length>length)return bad();if(body.length<length)return;}
      else{if(transfer!=='chunked'||headers.has('content-length'))return bad();const crlf=body.indexOf('\r\n');if(crlf<0){if(body.length>4)bad();return;}const raw=body.subarray(0,crlf).toString('latin1');if(!/^[1-9a-f][0-9a-f]{0,3}$/iu.test(raw))return bad();const length=parseInt(raw,16),tail=crlf+2+length;if(length>4096||body.length>tail+7)return bad();if(body.length<tail+7)return;if(!body.subarray(tail).equals(Buffer.from('\r\n0\r\n\r\n')))return bad();body=body.subarray(crlf+2,tail);}
      const text=new TextDecoder('utf-8',{fatal:true}).decode(body),value:unknown=JSON.parse(text);if(JSON.stringify(value)!==text||!isDeepStrictEqual(value,{app:'openmausbot',fleet:identity}))return bad();clean();resolve();
    }catch{bad();}};socket.on('data',received);socket.once('error',bad);socket.once('close',bad);socket.once('end',bad);
  });
}
