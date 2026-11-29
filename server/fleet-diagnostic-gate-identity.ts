import { constants,openSync,closeSync,readFileSync,fstatSync,lstatSync,realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { gateExecutable,gateInstallPath } from './fleet-diagnostic-fragment.ts';
import { parseFleetExistingInstallation } from './fleet-systemd/reopen-records.ts';
import { systemdRead } from './fleet-systemd/authority.ts';
const fail=():never=>{throw Error('diagnostic_gate_unqualified');};
const digest=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
export function verifyGateImage(b:Buffer){
 if(b.length<64||b.length>16*1024*1024||!b.subarray(0,7).equals(Buffer.from([127,69,76,70,2,1,1]))||b.readUInt16LE(16)!==2||b.readUInt16LE(18)!==183||b.readUInt32LE(20)!==1||b.readUInt16LE(52)!==64||b.readUInt16LE(54)!==56)fail();
 const off=Number(b.readBigUInt64LE(32)),count=b.readUInt16LE(56);if(!Number.isSafeInteger(off)||off<64||!count||count>128||off+56*count>b.length)fail();let entryCovered=false;const entry=b.readBigUInt64LE(24);
 for(let i=0;i<count;i++){const p=off+56*i,t=b.readUInt32LE(p),flags=b.readUInt32LE(p+4);if(t===2||t===3||t===1&&(flags&3)===3)fail();if(t===1&&(flags&1)){const a=b.readBigUInt64LE(p+16),n=b.readBigUInt64LE(p+32);if(entry>=a&&entry<a+n)entryCovered=true;}}
 if(!entryCovered)fail();
}
export function gateInstallPin(){
 const image=systemdRead(gateExecutable),sha=digest(image);verifyGateImage(image);
 if(realpathSync(gateInstallPath)!==gateInstallPath)fail();for(let p=dirname(gateInstallPath);;p=dirname(p)){const s=lstatSync(p);if(!s.isDirectory()||s.uid!==0||s.gid!==0||(s.mode&0o7022)!==0||(s.mode&0o001)===0)fail();if(p==='/')break;}
 const fd=openSync(gateInstallPath,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);try{const s=fstatSync(fd,{bigint:true});if(!s.isFile()||s.uid||s.gid||s.nlink!==1n||(s.mode&0o7777n)!==0o555n||s.size!==BigInt(image.length)||!image.equals(readFileSync(fd)))fail();const n=lstatSync(gateInstallPath,{bigint:true});if(n.dev!==s.dev||n.ino!==s.ino||n.ctimeNs!==s.ctimeNs)fail();const install=parseFleetExistingInstallation(systemdRead('/etc/openmausbot/fleet-install.json',false));if(install.pins['server/native/fleet-systemd/linux-arm64-gnu/fleet-diagnostic-gate']!==sha)fail();return {abi:'aarch64-linux-static-v1',path:gateInstallPath,sha256:sha,device:String(s.dev),inode:String(s.ino)};}finally{closeSync(fd);}
}
