import {withDiagnosticJoin} from './fleet-diagnostic-join.ts';
import { isDeepStrictEqual } from 'node:util';

const phases=['provision_private_assets','startup_fence','diagnostic_network','diagnostic_unit','diagnostic_start','diagnostic_identity'] as const;
type Phase=typeof phases[number];
type Checkpoint={sequence:number;workspaceId:string|null;phase:string;outcome:string};
type Action<T=void>=()=>Promise<T>|T;
type Probe={proof: Action<object>; getIdentity: Action; close: Action};
type Held={workspaceId:string;current():void;read():Checkpoint[];append(phase:Phase,outcome:'started'|'confirmed'):void;cold:Action;release:Action;assets:Action;publicClosed:Action;fence:Action;createNetwork:Action;network:Action<string>;publish:Action;unit:Action;inactive:Action;start:Action;invocation:Action<object>;connect(invocation:object):Promise<Probe>|Probe};
const block=():never=>{throw new Error('diagnostic_identity_conflict');};
export async function runHeldDiagnostic(h:Held) {
  const step=async<T>(action:Action<T>)=>{h.current();const result=await action();h.current();return result;};
  const first=h.read();let cursor=first.length;
  const prefix=()=>{h.current();const records=h.read();if(cursor<4 || cursor>12 || records.length!==cursor || !isDeepStrictEqual(records.slice(0,first.length),first) || records.some((e,i)=>e.workspaceId!==h.workspaceId || e.sequence!==i+1 || e.phase!==phases[i>>1] || e.outcome!==(i%2?'confirmed':'started')))block();};
  const append=(phase:Phase,outcome:'started'|'confirmed')=>{prefix();h.append(phase,outcome);cursor++;prefix();};
  const common=async()=>{prefix();await step(h.release);await step(h.assets);await step(h.publicClosed);await step(h.fence);prefix();};
  let namespace:string|undefined;
  const network=async()=>{const current=await step(h.network);if(!current || namespace!==undefined && current!==namespace)block();namespace=current;};
  const bound=async()=>{await common();await network();await step(h.unit);prefix();};
  prefix();await common();
  if(cursor<=6)await step(h.cold);
  if(cursor===4){append('diagnostic_network','started');await step(h.createNetwork);}
  await network();if(cursor===5)append('diagnostic_network','confirmed');
  if(cursor===6){await common();await network();await step(h.cold);append('diagnostic_unit','started');await step(h.publish);}
  await bound();if(cursor===7)append('diagnostic_unit','confirmed');
  if(cursor===8){await step(h.inactive);append('diagnostic_start','started');await bound();await step(h.inactive);await step(h.start);}
  const invocation=await step(h.invocation);
  const same=async()=>{await bound();if(!isDeepStrictEqual(await step(h.invocation),invocation))block();};
  await same();if(cursor===9)append('diagnostic_start','confirmed');
  if(cursor===10)append('diagnostic_identity','started');
  h.current();const connection=await h.connect(invocation);
  await withDiagnosticJoin(async()=>{
    await same();const peer=await step(connection.proof);await same();
    if(!isDeepStrictEqual(await step(connection.proof),peer))block();
    await step(connection.getIdentity);await same();
    if(!isDeepStrictEqual(await step(connection.proof),peer))block();
    if(cursor===11)append('diagnostic_identity','confirmed');prefix();
  },async()=>{await connection.close();},h.current);
  return {status:'diagnostic_identity_observed',activationAllowed:false} as const;
}
