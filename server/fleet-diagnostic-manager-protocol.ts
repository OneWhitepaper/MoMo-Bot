import {fleetPlatformGrantSchema} from './fleet-platform-client.ts';
import {fleetRecoverySeedDeliverySchema} from '../packages/platform-contracts/src/fleet-recovery-seed.ts';
import {Socket} from 'node:net';
const hex=/^[0-9a-f]{64}$/u,uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u;
const fail=():never=>{throw Error('diagnostic_monitor_refused');};
export function encodeMonitorRequest(input:{operationId:string;checkpoint:number;effect:string;childPublication:string}){
 if(!uuid.test(input.operationId)||![5,7,9,11].includes(input.checkpoint)||!hex.test(input.effect)||!hex.test(input.childPublication))fail();
 return `D1 ${input.operationId} ${input.checkpoint} ${input.effect} ${input.childPublication}\n`;
}
type Prepare=(hash:string,checkSocket:()=>void)=>void;
function exchange(msg:string,maximum:number,check:()=>void,signal:AbortSignal,prepare?:Prepare){
 check();signal.throwIfAborted();return exchangeDiagnosticSocket(new Socket().connect('/run/momo-fleet-diagnostic/diagnostic-manager.sock'),msg,maximum,check,signal,prepare);
}
export async function exchangeDiagnosticSocket(s:Socket,msg:string,maximum:number,check:()=>void,signal:AbortSignal,prepare?:Prepare){
 let fault:unknown,closed=false,answer='';s.on('error',e=>{fault??=e;});const done=new Promise<void>(resolve=>s.once('close',()=>{closed=true;resolve();}));
 const cancel=()=>{fault??=Error('diagnostic_monitor_cancelled');s.destroy();},timeout=setTimeout(cancel,58000),monitor=setInterval(()=>{try{check();signal.throwIfAborted();}catch(e){fault??=e;s.destroy();}},50);signal.addEventListener('abort',cancel,{once:true});let prepared='';const checkSocket=()=>{check();signal.throwIfAborted();if(fault!==undefined||s.destroyed||s.readableEnded||!s.writable)fail();};s.on('data',b=>{try{if(!Buffer.isBuffer(b)||b.some(byte=>byte>0x7f))return cancel();answer+=b.toString('latin1');if(answer.length>maximum)return cancel();if(prepare&&!prepared&&answer.includes('\n')){const match=/^P1 ([0-9a-f]{64})\n$/u.exec(answer);if(!match||match[0]!==answer)return cancel();prepared=match[1]!;answer='';checkSocket();prepare(prepared,checkSocket);checkSocket();s.write('A1 '+prepared+'\n');}}catch(e){fault??=e;s.destroy();}});
 try{const send=()=>{try{checkSocket();s.write(msg);}catch(e){fault??=e;s.destroy();}};if(s.connecting)s.once('connect',send);else send();await done;check();signal.throwIfAborted();if(fault!==undefined)throw fault;
  if(prepare&&(!prepared||answer!==`D1 ${prepared}\n`))return fail();return answer;
 }finally{if(!closed){s.destroy();await done;}clearTimeout(timeout);clearInterval(monitor);signal.removeEventListener('abort',cancel);}
}

export async function requestDiagnosticMonitor(input:Parameters<typeof encodeMonitorRequest>[0],check:()=>void,signal:AbortSignal,prepare?:(hash:string,checkSocket:()=>void)=>void){if((input.checkpoint===11)!==!!prepare)return fail();const answer=await exchange(encodeMonitorRequest(input),100,check,signal,prepare),m=/^D1 ([0-9a-f]{64})\n$/u.exec(answer);if(!m||m[0]!==answer)return fail();return m[1]!;}
export async function requestDiagnosticLease(child:string,observation:string,check:()=>void,signal:AbortSignal){
 if(!uuid.test(child)||!hex.test(observation))return fail();const answer=await exchange(`L1 ${child} ${observation}\n`,16384,check,signal);
 if(!answer.startsWith('L1 ')||!answer.endsWith('\n'))return fail();const value=JSON.parse(answer.slice(3,-1));
 if(Object.keys(value).sort().join(':')!=='bootExpires:expires:grant:seed'||!Number.isSafeInteger(value.bootExpires)||!Number.isSafeInteger(value.expires))return fail();
 const grant=fleetPlatformGrantSchema.parse(value.grant),seed=fleetRecoverySeedDeliverySchema.parse(value.seed);if(value.expires!==Math.min(Date.parse(grant.expiresAt),Date.parse(seed.expiresAt))||Date.now()>=value.expires)return fail();check();return {grant,seed,bootExpires:Number(value.bootExpires)};
}
