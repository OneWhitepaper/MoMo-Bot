import { isDeepStrictEqual } from 'node:util';

type Target = Readonly<{slug: string; uid: number; port: number}>;
const block = (): never => { throw new Error('diagnostic_network_unmeasured'); };
const obj = (v: unknown): Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : block();
const arr = (v: unknown): unknown[] => Array.isArray(v) ? v : block();
function target(r: Target) {
  if (!/^[a-z][a-z0-9-]{1,30}$/u.test(r.slug) || !Number.isSafeInteger(r.uid) || r.uid < 1000 || r.uid > 4294967294 || !Number.isSafeInteger(r.port) || r.port < 1024 || r.port > 65534) block();
}
export function namespaceName(r: Target) { target(r); return `momo-diagnostic-${r.slug}`; }
export function serviceIsolation(r: Target) {
  return ['[Service]', 'Slice=system.slice', `NetworkNamespacePath=/run/netns/${namespaceName(r)}`, 'RestrictAddressFamilies=AF_INET', 'RestrictNamespaces=yes', 'PrivateDevices=yes', 'CapabilityBoundingSet=', 'AmbientCapabilities=', 'NoNewPrivileges=yes', 'SystemCallArchitectures=native', 'SystemCallFilter=~io_uring_setup io_uring_register io_uring_enter setns unshare', ''].join('\n');
}
export function networkRules(r: Target) {
  target(r);
  const rules=[`oifname "lo" ip daddr 127.0.0.1 tcp dport ${r.port} meta skuid { 0, ${r.uid} } accept`, `oifname "lo" ip saddr 127.0.0.1 tcp sport ${r.port} meta skuid ${r.uid} ct state established ct direction reply accept`];
  const chain='type filter hook output priority filter; policy drop;';
  return {batch:['create table inet momo_diagnostic',`add chain inet momo_diagnostic output { ${chain} }`,...rules.map(rule=>`add rule inet momo_diagnostic output ${rule}`),''].join('\n'), listing:['table inet momo_diagnostic {','\tchain output {',`\t\t${chain}`,...rules.map(rule=>'\t\t'+rule),'\t}','}',''].join('\n')};
}
export function measureNetworkState(r: Target, raw: unknown) {
  const v=obj(raw); const ns=v.netns;
  if (typeof ns!=='string' || !/^net:\[[1-9][0-9]{0,19}\]$/u.test(ns) || v.pinnedNetns!==ns || typeof v.hostNetns!=='string' || !/^net:\[[1-9][0-9]{0,19}\]$/u.test(v.hostNetns) || ns===v.hostNetns || v.rules!==networkRules(r).listing) return block();
  const [link,...others]=arr(v.links).map(obj); if (others.length || !link || link.ifname!=='lo' || link.ifindex!==1 || link.link_type!=='loopback' || link.master!==undefined || link.linkinfo!==undefined || !isDeepStrictEqual(arr(link.flags).slice().sort(),['LOOPBACK','LOWER_UP','UP'])) block();
  const [addr,...extra]=arr(v.addresses).map(obj); if (!addr || extra.length || addr.ifname!=='lo' || addr.ifindex!==1) return block();
  const addresses=arr(addr.addr_info).map(obj).map(a=>[a.family,a.local,a.prefixlen,a.scope].join('|')).sort();
  if (!isDeepStrictEqual(addresses,['inet|127.0.0.1|8|host']) && !isDeepStrictEqual(addresses,['inet6|::1|128|host','inet|127.0.0.1|8|host'])) block();
  const routes = [];
  for (const rawRoute of arr(v.routes)) {
    const route=obj(rawRoute); if (!['127.0.0.0/8','127.0.0.1','127.255.255.255','::1'].includes(String(route.dst)) || route.dev!=='lo' || route.table!=='local' || !['local','broadcast'].includes(String(route.type)) || !Object.keys(route).every(k=>['dst','dev','table','type','protocol','scope','prefsrc','flags','metric','pref'].includes(k))) block();
    routes.push(JSON.stringify(Object.entries(route).sort(([a],[b])=>a.localeCompare(b,'en'))));
  }
  return { namespace: ns, linksRoutes: { link: [1,'lo','loopback','LOOPBACK,LOWER_UP,UP'], addresses, routes: routes.sort() } };
}

export function measureNetwork(r: Target, raw: unknown) { return measureNetworkState(r,raw).namespace; }
