import {withDiagnosticJoin} from './fleet-diagnostic-join.ts';
import { isDeepStrictEqual as equal } from 'node:util';
import type { adoptFleetPendingProvisionSession } from './fleet-pending-session.ts';
import { openEffectDirectory, checkEffectChain, evidenceDigest } from './fleet-diagnostic-evidence.ts';
import { requestDiagnosticMonitor } from './fleet-diagnostic-manager-protocol.ts';
import { measureTransition, byteDigest } from './fleet-diagnostic-transition.ts';
import { readDiagnosticNamespace } from './fleet-diagnostic-netns.ts';
import { readClosedDiagnosticSite } from './fleet-diagnostic-route.ts';
import { verifyDiagnosticActiveAssets, verifyFleetRecoveryPrivateAssets } from './fleet-recovery-private-assets.ts';
import { measureExistingFleetStartupFence } from './fleet-startup-fence.ts';
import { serializeFleetPublication } from './fleet-publication.ts';

type Pending = ReturnType<typeof adoptFleetPendingProvisionSession>;
type Assets = Parameters<typeof verifyDiagnosticActiveAssets>[0];
const phases = ['diagnostic_network','diagnostic_unit','diagnostic_start','diagnostic_identity'] as const;
const refuse = (): never => { throw Error('diagnostic_continuity_unproven'); };

export async function continueHeldDiagnostic(assets: Assets, pending: Pending, expires: number) {
  const {command, reservation, signal} = assets, id = command.operationId;
  const current = () => { assets.check(); signal.throwIfAborted(); if (Date.now() >= expires) refuse(); };
  const read = () => { current(); const child = pending.read(id); if (!child || child.record.status !== 'running' || child.publication.phase !== 'claimed' || !equal(child.record.command,command)) return refuse(); return child; };
  const first = read();
  if (first.record.checkpoints.length !== 4 || first.record.checkpoints.some((c,i) => c.sequence !== i+1 || c.workspaceId !== reservation.workspaceId || c.phase !== (i<2?'provision_private_assets':'startup_fence') || c.outcome !== (i%2?'confirmed':'started'))) refuse();
  const registry = pending.readRecoveryRegistry(id), {identity} = await measureTransition(assets,registry,expires,current);
  const store = openEffectDirectory(id);
  return withDiagnosticJoin(async()=>{
    const verify = async (seq: number) => {
      current(); const child = read(); if (child.record.checkpoints.length !== seq-1 || pending.readRecoveryRegistry(id)!==registry) refuse();
      checkEffectChain(child.record.checkpoints,identity.sourcePublication,store);
      await (seq <= 7 ? verifyFleetRecoveryPrivateAssets : verifyDiagnosticActiveAssets)(assets); current();
      await measureExistingFleetStartupFence(registry,signal,current); current();
      await readClosedDiagnosticSite(assets.source.seedMetadata.publicOrigin,signal,current,identity.siteTrust); current();
      if(seq>6){const ns=await readDiagnosticNamespace(reservation,signal,current);current();if(!equal(store.read(6).body,{device:ns.device,inode:ns.inode,linksRoutes:ns.linksRoutes,policy:identity.policy}))refuse();}
    };
    const append = (seq:number, hash:string,admission?:()=>void) => {
      const child=read(), previous=checkEffectChain(child.record.checkpoints,identity.sourcePublication,store), receipt=store.read(seq);
      if(child.record.checkpoints.length!==seq-1 || receipt.predecessor!==previous || evidenceDigest(receipt)!==hash) refuse();
      const record={sequence:seq,phase:phases[(seq-5)>>1],workspaceId:reservation.workspaceId,outcome:seq%2?'started':'confirmed',at:new Date().toISOString(),evidenceSha256:hash};
      current();pending.checkpointRecover(id,record,admission);current();
      if(checkEffectChain(read().record.checkpoints,identity.sourcePublication,store)!==hash)refuse();
    };
    const local=(seq:number,value:unknown)=>{const prior=checkEffectChain(read().record.checkpoints,identity.sourcePublication,store);current();append(seq,store.publish(seq,prior,value,current));};
    for(const seq of [5,7,9,11]){
      await verify(seq);
      if(seq===5)local(seq,identity);
      if(seq===7)local(seq,{transition:evidenceDigest(store.read(5)),namespace:store.read(6).body,fragment:identity.derivedUnit,selection:identity.selection,isolation:identity.isolation,gate:identity.gate,inventory:identity.inventory});
      if(seq===9)append(seq,evidenceDigest(store.read(9)));
      if(seq===11)local(seq,{start:evidenceDigest(store.read(10)),scope:'diagnostic-identity-v1'});
      const child=read(),effect=checkEffectChain(child.record.checkpoints,identity.sourcePublication,store);
      if(seq===11)await verify(12);
      const confirmed=await requestDiagnosticMonitor({operationId:id,checkpoint:seq,effect,childPublication:byteDigest(serializeFleetPublication(child))},current,signal,seq===11?(hash,transport)=>append(12,hash,transport):undefined);
      current();if(seq!==11){await verify(seq+1);append(seq+1,confirmed);}else if(checkEffectChain(read().record.checkpoints,identity.sourcePublication,store)!==confirmed)refuse();
    }
    current();return {status:'diagnostic_identity_observed',activationAllowed:false,operationId:id,workspaceId:reservation.workspaceId} as const;
  },async()=>store.close(),current);
}
