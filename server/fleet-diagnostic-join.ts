import type {Socket} from 'node:net';

export async function withDiagnosticJoin<T>(operation:()=>Promise<T>,close:()=>Promise<void>,current:()=>void):Promise<T>{
  let result:T|undefined,failed=false,first:unknown;
  try{result=await operation();}catch(error){failed=true;first=error;}
  try{await close();}catch(error){if(!failed){failed=true;first=error;}}
  try{current();}catch(error){if(!failed){failed=true;first=error;}}
  if(failed)throw first;return result as T;
}
export function ownDiagnosticSocket(socket:Socket,signal:AbortSignal,current:()=>void,timeoutMs:number){
  let fault:unknown;let closing:Promise<void>|undefined;const record=(reason:unknown)=>{fault??=reason??Error('diagnostic_transport_unavailable');};
  socket.on('error',record);const joined=new Promise<void>(resolve=>socket.once('close',hadError=>{if(hadError)record(Error('diagnostic_socket_failed'));resolve();}));
  const abort=()=>{record(signal.reason);socket.destroy();};const timeout=setTimeout(()=>{record(Error('diagnostic_socket_timeout'));socket.destroy();},timeoutMs);
  const monitor=setInterval(()=>{try{current();}catch(error){record(error);socket.destroy();}},50);
  signal.addEventListener('abort',abort,{once:true});if(signal.aborted)abort();
  const check=()=>{if(fault!==undefined)throw fault;current();};
  const close=()=>closing??=(async()=>{try{socket.destroy();await joined;}finally{clearInterval(monitor);clearTimeout(timeout);signal.removeEventListener('abort',abort);socket.off('error',record);}check();})();
  return {check,close};
}
