import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ip = '/usr/sbin/ip', sysctl = '/usr/sbin/sysctl', socat = '/usr/bin/socat';
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u;
const runtimePorts = { home: 18200, team: 18210 };
const addresses = { runtime: '11.77.0.1', tls: '11.77.0.2' };
const environment = { PATH: '/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C' };
const nodeEvidenceProgram = "const fs=require('node:fs'),os=require('node:os');console.log(JSON.stringify({networkNamespace:fs.readlinkSync('/proc/self/ns/net'),addresses:Object.values(os.networkInterfaces()).flat().map(x=>x.address).sort(),ipForward:fs.readFileSync('/proc/sys/net/ipv4/ip_forward','utf8').trim(),ipv6Disabled:fs.readFileSync('/proc/sys/net/ipv6/conf/all/disable_ipv6','utf8').trim()}))";
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const sha256 = /^[a-f0-9]{64}$/u;
const delay = ms => new Promise(done => setTimeout(done, ms));

/** Privileged code, configuration and journals require root-owned nonreplaceable ancestors and exact admitted bytes. */
export function verifyCloudLinuxNetworkControlEvidence(plan, value, expected) {
  verifyControlInputs(plan, value, expected);
  const marker = value.marker;
  assert.equal(marker.path, '/var/lib/momo-fixture-owner.json'); assert.equal(marker.kind, 'file'); assert.equal(marker.uid, 0); assert.equal(marker.nlink, 1);
  assert.ok([0o600, 0o644].includes(marker.mode));
  assert.deepEqual(marker.value, { owner: plan.config.vmOwner, purpose: 'momo-fleet-disposable-preflight' });
  return { status: 'control_verified', owner: plan.owner };
}

function verifyControlInputs(plan, value, expected) {
  assert.ok(sha256.test(expected.helperSha256) && sha256.test(expected.configSha256));
  verifyControlDirectories(plan, value.directories);
  for (const [field, path, mode, digest] of [['helper', plan.helper, 0o444, expected.helperSha256], ['config', plan.configFile, 0o600, expected.configSha256]]) {
    verifyControlFile(value[field], path, mode); assert.equal(value[field].sha256, digest);
  }
}

function verifyControlDirectories(plan, directories) {
  assert.deepEqual(directories.map(row => row.path), plan.controlAncestors);
  for (const row of directories) {
    assert.equal(row.kind, 'directory'); assert.equal(row.uid, 0); assert.ok(Number.isInteger(row.mode) && row.mode >= 0 && row.mode <= 0o777); assert.equal(row.mode & 0o022, 0);
    if (row.path === plan.controlDirectory) assert.equal(row.mode, 0o700);
  }
}

function verifyControlFile(row, path, mode) {
  assert.equal(row.path, path); assert.equal(row.kind, 'file'); assert.equal(row.uid, 0); assert.equal(row.mode, mode); assert.equal(row.nlink, 1);
}

function controlLayout(owner) {
  const controlDirectory = `/var/lib/momo-h5-control/${owner}`;
  return { controlDirectory, helper: `${controlDirectory}/cloud-home-linux-network.mjs`, configFile: `${controlDirectory}/network-config.json`, controlAncestors: ['/', '/var', '/var/lib', '/var/lib/momo-h5-control', controlDirectory] };
}

/** A stopped owned Unix socket may have unlinked itself; a different present inode never grants deletion. */
export function verifyCloudLinuxNetworkSocketRemoval(recorded, current) {
  assert.ok(recorded && /^[0-9]+$/u.test(recorded.dev) && /^[1-9][0-9]*$/u.test(recorded.ino));
  assert.equal(recorded.uid, 0); assert.equal(recorded.mode, 0o600);
  if (current === null) return { action: 'verified_absent' };
  const { kind, ...metadata } = current; assert.equal(kind, 'socket'); assert.deepEqual(metadata, recorded);
  return { action: 'remove_owned_socket' };
}

function checkedConfig(value) {
  assert.ok(value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype, 'Invalid network fixture configuration');
  assert.deepEqual(Object.keys(value).sort(), ['edgePort', 'owner', 'version', 'vmOwner']);
  assert.equal(value.version, 1);
  assert.ok(typeof value.owner === 'string' && uuid.test(value.owner) && typeof value.vmOwner === 'string' && uuid.test(value.vmOwner));
  assert.ok(Number.isInteger(value.edgePort) && value.edgePort > 1024 && value.edgePort <= 65535 && !Object.values(runtimePorts).includes(value.edgePort));
  return { version: 1, owner: value.owner, vmOwner: value.vmOwner, edgePort: value.edgePort };
}

/** Fixed fixture operations contain no caller-selected addresses, commands, account names or destinations. */
export function buildCloudLinuxNetworkPlan(input) {
  const config = checkedConfig(input), short = config.owner.replaceAll('-', '').slice(0, 10);
  const guest = `/opt/momo-h5-${config.owner}`, control = controlLayout(config.owner), network = `${control.controlDirectory}/network`, sockets = `/run/momo-h5-${config.owner}`;
  const namespaces = { runtime: `momo-h5-${config.owner}-r`, tls: `momo-h5-${config.owner}-t` };
  const interfaces = { runtime: `mh5r${short}`, tls: `mh5t${short}` };
  const relayName = `relay-${config.owner}.homes.example.test`;
  const command = (id, args, file = ip) => ({ id, file, args });
  const prepare = [command('namespace-runtime', ['netns', 'add', namespaces.runtime]), command('namespace-tls', ['netns', 'add', namespaces.tls])];
  for (const role of ['runtime', 'tls']) prepare.push(command(`disable-forwarding-${role}`, ['netns', 'exec', namespaces[role], sysctl, '-q', '-w', 'net.ipv4.ip_forward=0', 'net.ipv6.conf.all.disable_ipv6=1', 'net.ipv6.conf.default.disable_ipv6=1']));
  prepare.push(command('veth-create', ['link', 'add', interfaces.runtime, 'type', 'veth', 'peer', 'name', interfaces.tls]));
  for (const role of ['runtime', 'tls']) {
    prepare.push(command(`veth-alias-${role}`, ['link', 'set', 'dev', interfaces[role], 'alias', `momo-h5:${config.owner}:${role}`]));
    prepare.push(command(`veth-move-${role}`, ['link', 'set', 'dev', interfaces[role], 'netns', namespaces[role]]));
  }
  for (const role of ['runtime', 'tls']) {
    const peer = role === 'runtime' ? 'tls' : 'runtime';
    prepare.push(command(`disable-interface-ipv6-${role}`, ['netns', 'exec', namespaces[role], sysctl, '-q', '-w', `net.ipv6.conf.${interfaces[role]}.disable_ipv6=1`]));
    prepare.push(command(`address-${role}`, ['-n', namespaces[role], 'address', 'add', `${addresses[role]}/32`, 'dev', interfaces[role]]));
    prepare.push(command(`loopback-up-${role}`, ['-n', namespaces[role], 'link', 'set', 'dev', 'lo', 'up']));
    prepare.push(command(`veth-up-${role}`, ['-n', namespaces[role], 'link', 'set', 'dev', interfaces[role], 'up']));
    prepare.push(command(`peer-route-${role}`, ['-n', namespaces[role], '-4', 'route', 'add', `${addresses[peer]}/32`, 'dev', interfaces[role], 'scope', 'link']));
  }
  const forwarders = [
    { id: 'tls-root', namespace: 'root', file: socat, args: [`UNIX-LISTEN:${sockets}/tls.sock,fork,mode=0600`, `TCP4:127.0.0.1:${config.edgePort}`], socket: `${sockets}/tls.sock` },
    { id: 'tls-peer', namespace: 'tls', file: ip, args: ['netns', 'exec', namespaces.tls, socat, `TCP4-LISTEN:${config.edgePort},bind=${addresses.tls},reuseaddr,fork`, `UNIX-CONNECT:${sockets}/tls.sock`], listener: { address: addresses.tls, port: config.edgePort } },
  ];
  for (const role of ['home', 'team']) {
    forwarders.push({ id: `runtime-${role}-inner`, namespace: 'runtime', file: ip, args: ['netns', 'exec', namespaces.runtime, socat, `UNIX-LISTEN:${sockets}/runtime-${role}.sock,fork,mode=0600`, `TCP4:127.0.0.1:${runtimePorts[role]}`], socket: `${sockets}/runtime-${role}.sock` });
    forwarders.push({ id: `runtime-${role}-root`, namespace: 'root', file: socat, args: [`TCP4-LISTEN:${runtimePorts[role]},bind=127.0.0.1,reuseaddr,fork`, `UNIX-CONNECT:${sockets}/runtime-${role}.sock`], listener: { address: '127.0.0.1', port: runtimePorts[role] } });
  }
  const reads = [['addresses', ['-j', 'address', 'show']], ['links', ['-j', '-d', 'link', 'show']], ['routes4', ['-j', '-4', 'route', 'show', 'table', 'all']], ['routes6', ['-j', '-6', 'route', 'show', 'table', 'all']], ['rules4', ['-j', '-4', 'rule', 'show']], ['rules6', ['-j', '-6', 'rule', 'show']]];
  const evidence = [], nodeEvidence = [], processEvidence = [];
  for (const role of ['runtime', 'tls']) {
    for (const [id, args] of reads) {
      evidence.push(command(`${role}-${id}`, ['-n', namespaces[role], ...args]));
    }
    evidence.push(command(`${role}-routeGet`, ['-n', namespaces[role], '-j', '-4', 'route', 'get', addresses[role === 'runtime' ? 'tls' : 'runtime']]));
    nodeEvidence.push(command(role, ['netns', 'exec', namespaces[role], '/usr/local/bin/node', '-e', nodeEvidenceProgram]));
    processEvidence.push(command(role, ['netns', 'pids', namespaces[role]]));
  }
  const cleanupSocketEvidence = ['root', 'runtime', 'tls'].map(role => {
    const listeners = role === 'root' ? ['127.0.0.1:18200', '127.0.0.1:18210'] : role === 'tls' ? [`${addresses.tls}:${config.edgePort}`] : [];
    const program = `const fs=require('node:fs');const targets=${JSON.stringify(listeners)}.map(x=>{const [a,p]=x.split(':');return a.split('.').reverse().map(n=>Number(n).toString(16).padStart(2,'0')).join('').toUpperCase()+':'+Number(p).toString(16).padStart(4,'0').toUpperCase()});const paths=${JSON.stringify([`${sockets}/tls.sock`, `${sockets}/runtime-home.sock`, `${sockets}/runtime-team.sock`])};console.log(JSON.stringify({tcp:fs.readFileSync('/proc/net/tcp','utf8').trim().split('\\n').slice(1).map(x=>x.trim().split(/\\s+/)).filter(x=>x[3]==='0A'&&targets.includes(x[1])).map(x=>({address:x[1],inode:x[9]})),unix:fs.readFileSync('/proc/net/unix','utf8').trim().split('\\n').slice(1).map(x=>x.trim().split(/\\s+/)).filter(x=>paths.includes(x[7])).map(x=>({path:x[7],inode:x[6]}))}))`;
    return role === 'root' ? command(role, ['-e', program], '/usr/local/bin/node') : command(role, ['netns', 'exec', namespaces[role], '/usr/local/bin/node', '-e', program]);
  });
  return { schemaVersion: 1, config, owner: config.owner, guest, ...control, network, sockets, relayName, namespaces, interfaces, addresses: { ...addresses }, runtimePorts: { ...runtimePorts },
    resolverDirectory: `/etc/netns/${namespaces.runtime}`, hosts: `127.0.0.1 localhost\n${addresses.tls} ${relayName}\n`, resolver: 'nameserver 127.0.0.1\noptions attempts:1 timeout:1\n',
    commands: { prepare, evidence, nodeEvidence, processEvidence, cleanupSocketEvidence,
      rootEvidence: reads.map(([id, args]) => command(id, args)), rootNodeEvidence: command('root', ['-e', nodeEvidenceProgram], '/usr/local/bin/node'),
      preflight: [command('fixture-user', ['-u', 'momofixture'], '/usr/bin/id'), command('root-links', ['-j', 'link', 'show'])],
      cleanupCheck: command('runtime-link', ['-n', namespaces.runtime, '-j', '-d', 'link', 'show', 'dev', interfaces.runtime]),
      cleanup: [command('delete-veth', ['-n', namespaces.runtime, 'link', 'delete', 'dev', interfaces.runtime]), command('delete-tls', ['netns', 'delete', namespaces.tls]), command('delete-runtime', ['netns', 'delete', namespaces.runtime])] },
    forwarders, runtimeLaunchPrefix: [ip, 'netns', 'exec', namespaces.runtime, '/usr/sbin/runuser', '-u', 'momofixture', '--', '/usr/local/bin/node'],
    limitations: ['Unexecuted fixture plan until reviewed and admitted', 'No production egress changes', 'Only a disconnected synthetic public-address-class peer', 'No vendor CLI or real public routing qualification'] };
}

/** Evidence must show the TLS peer is absent from the runtime/gate namespace's own addresses and no external route exists. */
export function verifyCloudLinuxNetworkEvidence(plan, value) {
  assert.equal(value.owner, plan.owner);
  verifyRootSnapshots(plan, value.root);
  const identities = new Set([value.root.before.node.networkNamespace]);
  for (const role of ['runtime', 'tls']) {
    const row = value.namespaces[role], peer = role === 'runtime' ? 'tls' : 'runtime';
    assert.equal(row.name, plan.namespaces[role]);
    assert.equal(row.node.networkNamespace, `net:[${row.identity.ino}]`);
    assert.equal(identities.has(row.node.networkNamespace), false); identities.add(row.node.networkNamespace);
    assert.equal(row.node.ipForward, '0'); assert.equal(row.node.ipv6Disabled, '1');
    assert.deepEqual([...row.node.addresses].sort(), ['127.0.0.1', plan.addresses[role]].sort());
    assert.deepEqual(row.links.map(link => link.ifname).sort(), ['lo', plan.interfaces[role]].sort());
    const link = row.links.find(item => item.ifname === plan.interfaces[role]);
    assert.equal(link.ifalias, `momo-h5:${plan.owner}:${role}`);
    assert.ok(link.flags.includes('UP'));
    assert.ok(Number.isSafeInteger(link.ifindex) && Number.isSafeInteger(link.link_index));
    assert.deepEqual(row.addresses.map(item => item.ifname).sort(), ['lo', plan.interfaces[role]].sort());
    const all = row.addresses.flatMap(item => item.addr_info.map(address => ({ ...address, interface: item.ifname })));
    assert.equal(all.length, 2);
    assert.ok(all.some(address => address.family === 'inet' && address.local === '127.0.0.1' && address.prefixlen === 8 && address.interface === 'lo'));
    assert.ok(all.some(address => address.family === 'inet' && address.local === plan.addresses[role] && address.prefixlen === 32 && address.interface === plan.interfaces[role]));
    const allowed = new Set(['127.0.0.0/8', '127.0.0.0', '127.0.0.1', '127.0.0.1/32', '127.255.255.255', '127.255.255.255/32', plan.addresses[role], `${plan.addresses[role]}/32`, plan.addresses[peer], `${plan.addresses[peer]}/32`]);
    assert.ok(row.routes4.length > 0 && row.routes4.length <= 10);
    for (const route of row.routes4) assert.ok(allowed.has(route.dst) && ['lo', plan.interfaces[role]].includes(route.dev) && !route.gateway && !route.via && ['local', 'main', undefined].includes(route.table));
    assert.ok(row.routes4.some(route => [plan.addresses[peer], `${plan.addresses[peer]}/32`].includes(route.dst) && route.dev === plan.interfaces[role] && route.scope === 'link' && !route.type));
    assert.deepEqual(row.routes6, []);
    assert.deepEqual(row.rules4.map(rule => [rule.priority, rule.table]), [[0, 'local'], [32766, 'main'], [32767, 'default']]);
    assert.deepEqual(row.rules6.map(rule => [rule.priority, rule.table]), [[0, 'local'], [32766, 'main']]);
    assert.equal(row.routeGet.length, 1);
    assert.equal(row.routeGet[0].dst, plan.addresses[peer]); assert.equal(row.routeGet[0].dev, plan.interfaces[role]); assert.equal(row.routeGet[0].prefsrc, plan.addresses[role]);
    assert.ok(!row.routeGet[0].gateway && !row.routeGet[0].type);
  }
  const runtime = value.namespaces.runtime.links.find(link => link.ifname === plan.interfaces.runtime), tls = value.namespaces.tls.links.find(link => link.ifname === plan.interfaces.tls);
  assert.equal(runtime.link_index, tls.ifindex); assert.equal(tls.link_index, runtime.ifindex);
  return { status: 'topology_verified', owner: plan.owner, runtimePeerIsOwn: false, externalRoutes: false };
}

function verifyRootSnapshots(plan, root) {
  assert.ok(root && root.before && root.after, 'Root namespace snapshots are required');
  for (const row of [root.before, root.after]) {
    for (const field of ['addresses', 'links', 'routes4', 'routes6', 'rules4', 'rules6']) assert.ok(Array.isArray(row[field]));
    assert.match(row.node.networkNamespace, /^net:\[[0-9]+\]$/u); assert.ok(Array.isArray(row.node.addresses));
    assert.ok(row.links.every(link => !Object.values(plan.interfaces).includes(link.ifname)));
    for (const address of Object.values(plan.addresses)) {
      assert.equal(row.node.addresses.includes(address), false, 'Fixture address is owned by the root namespace');
      assert.ok(row.addresses.every(link => link.addr_info.every(item => item.local !== address)));
    }
  }
  const { addressSample: priorSample, addresses: priorAddresses, ...priorTopology } = root.before;
  const { addressSample: currentSample, addresses: currentAddresses, ...currentTopology } = root.after;
  for (const sample of [priorSample, currentSample]) {
    assert.ok(sample, 'Root address sampling windows are required');
    assert.ok(Number.isSafeInteger(sample.startedAtMs) && sample.startedAtMs >= 0);
    assert.ok(Number.isSafeInteger(sample.endedAtMs) && sample.endedAtMs >= sample.startedAtMs);
  }
  assert.ok(currentSample === priorSample || currentSample.startedAtMs >= priorSample.endedAtMs, 'Root address samples are out of order');
  const maxElapsedSeconds = Math.ceil((currentSample.endedAtMs - priorSample.startedAtMs) / 1000);
  const minElapsedSeconds = Math.max(0, Math.floor((currentSample.startedAtMs - priorSample.endedAtMs) / 1000));
  assert.deepEqual(currentTopology, priorTopology, 'Root network interfaces, routes, rules or namespace flags changed');
  const comparableAddresses = currentAddresses.map((link, linkIndex) => ({
    ...link,
    addr_info: link.addr_info.map((address, addressIndex) => {
      const previous = priorAddresses[linkIndex]?.addr_info[addressIndex];
      const comparable = { ...address };
      let countdown;
      // `ip -j address` reports remaining lifetimes in seconds. 0xffffffff means forever.
      for (const field of ['preferred_life_time', 'valid_life_time']) {
        const before = previous?.[field], after = address[field];
        if (Number.isInteger(before) && Number.isInteger(after) && before > 0 && before < 0xffffffff && after > 0 && after < 0xffffffff) {
          const elapsed = before - after;
          assert.ok(elapsed >= minElapsedSeconds && elapsed <= maxElapsedSeconds, 'Root network address lease countdown is outside the sampling window');
          assert.ok(countdown === undefined || elapsed === countdown, 'Root network address lease countdowns differ');
          countdown = elapsed;
          comparable[field] = before;
        }
      }
      return comparable;
    }),
  }));
  assert.deepEqual(comparableAddresses, priorAddresses, 'Root network addresses changed');
}

function command(spec) {
  return execFileSync(spec.file, spec.args, { encoding: 'utf8', timeout: 10000, maxBuffer: 2 * 1024 * 1024, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
}
async function identity(path) {
  const stat = await lstat(path, { bigint: true });
  assert.equal(stat.isSymbolicLink(), false);
  return { dev: String(stat.dev), ino: String(stat.ino), uid: Number(stat.uid), mode: Number(stat.mode & 0o777n) };
}
async function absent(path) {
  try { await lstat(path); return false; } catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}
async function sameIdentity(path, wanted) { assert.deepEqual(await identity(path), wanted, 'Owned fixture resource identity changed'); }
async function boundedJson(path) {
  const stat = await lstat(path);
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size > 0 && stat.size < 1024 * 1024);
  return JSON.parse(await readFile(path, 'utf8'));
}
async function controlMetadata(path) {
  assert.equal(await realpath(path), path);
  const stat = await lstat(path);
  return { path, kind: stat.isDirectory() ? 'directory' : stat.isFile() ? 'file' : 'other', uid: stat.uid, mode: stat.mode & 0o777, nlink: stat.nlink };
}
async function captureControlInputs(plan, expected) {
  const value = { directories: [] };
  for (const path of plan.controlAncestors) value.directories.push(await controlMetadata(path));
  verifyControlDirectories(plan, value.directories);
  for (const [field, path, mode] of [['helper', plan.helper, 0o444], ['config', plan.configFile, 0o600]]) {
    const row = await controlMetadata(path); verifyControlFile(row, path, mode); value[field] = { ...row, sha256: hash(await readFile(path)) };
  }
  verifyControlInputs(plan, value, expected);
  return value;
}
async function validateControl(plan, expected) {
  const value = await captureControlInputs(plan, expected);
  const marker = await controlMetadata('/var/lib/momo-fixture-owner.json'); assert.ok([0o600, 0o644].includes(marker.mode)); verifyControlFile(marker, '/var/lib/momo-fixture-owner.json', marker.mode);
  value.marker = { ...marker, value: await boundedJson('/var/lib/momo-fixture-owner.json') };
  verifyCloudLinuxNetworkControlEvidence(plan, value, expected);
  assert.equal(fileURLToPath(import.meta.url), plan.helper);
}
async function privateRootDirectory(path) {
  const row = await controlMetadata(path); assert.equal(row.kind, 'directory'); assert.equal(row.uid, 0); assert.equal(row.mode, 0o700);
}
async function save(plan, state) {
  await privateRootDirectory(plan.network);
  const temporary = join(plan.network, `state-${randomUUID()}.tmp`), destination = join(plan.network, 'state.json');
  await writeFile(temporary, JSON.stringify(state) + '\n', { flag: 'wx', mode: 0o600 });
  const file = await open(temporary, 'r'); try { await file.sync(); } finally { await file.close(); }
  await rename(temporary, destination);
  const directory = await open(plan.network, 'r'); try { await directory.sync(); } finally { await directory.close(); }
}
async function processIdentity(pid) {
  try {
    const text = await readFile(`/proc/${pid}/stat`, 'utf8'), fields = text.slice(text.lastIndexOf(')') + 2).trim().split(/\s+/u);
    return { pid, group: Number(fields[2]), session: Number(fields[3]), startTime: fields[19], namespace: await readlink(`/proc/${pid}/ns/net`) };
  } catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return null; throw error; }
}
async function captureForwarders(plan, state) {
  if (state.socketDirectory) { await privateRootDirectory(plan.sockets); await sameIdentity(plan.sockets, state.socketDirectory); }
  assert.equal(new Set(state.processes.map(item => item.id)).size, state.processes.length);
  const rows = [];
  for (const item of state.processes) {
    const spec = plan.forwarders.find(value => value.id === item.id); assert.ok(spec);
    assert.deepEqual(await processIdentity(item.receipt.pid), item.receipt, 'Recorded forwarder leader changed');
    const group = await members(item.receipt); assert.ok(group.some(row => row.pid === item.receipt.pid));
    const row = { id: item.id, leader: item.receipt, members: group };
    if (spec.socket) { assert.ok(state.sockets[spec.socket]); await sameIdentity(spec.socket, state.sockets[spec.socket]); row.socket = state.sockets[spec.socket]; }
    if (spec.listener) { assert.ok(item.listener); row.listener = await listenerIdentity(item.receipt.pid, spec.listener); assert.deepEqual(row.listener, item.listener, 'Recorded forwarder listener changed'); }
    rows.push(row);
  }
  if (state.status === 'prepared') assert.deepEqual(rows.map(row => row.id).sort(), plan.forwarders.map(row => row.id).sort());
  return rows;
}
async function listenerIdentity(pid, listener) {
  const address = listener.address.split('.').reverse().map(part => Number(part).toString(16).padStart(2, '0')).join('').toUpperCase();
  const target = `${address}:${listener.port.toString(16).padStart(4, '0').toUpperCase()}`;
  const rows = (await readFile(`/proc/${pid}/net/tcp`, 'utf8')).trim().split('\n').slice(1).map(line => line.trim().split(/\s+/u));
  const row = rows.find(fields => fields[1] === target && fields[3] === '0A');
  if (!row) return null;
  const inode = row[9];
  for (const fd of await readdir(`/proc/${pid}/fd`)) {
    try { if (await readlink(`/proc/${pid}/fd/${fd}`) === `socket:[${inode}]`) return { ...listener, inode }; }
    catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; }
  }
  return null;
}
async function members(receipt) {
  const result = [];
  for (const name of await readdir('/proc')) {
    if (!/^[1-9][0-9]*$/u.test(name)) continue;
    const value = await processIdentity(Number(name));
    if (value?.group !== receipt.pid || value.session !== receipt.pid) continue;
    assert.equal(value.namespace, receipt.namespace, 'Owned forwarder group changed namespace');
    assert.ok(BigInt(value.startTime) >= BigInt(receipt.startTime));
    result.push(value);
  }
  return result;
}
async function namespaceReferences(namespaces) {
  const targets = new Set(Object.values(namespaces).map(row => `net:[${row.ino}]`)), result = [];
  for (const name of await readdir('/proc')) {
    if (!/^[1-9][0-9]*$/u.test(name)) continue;
    try {
      if (targets.has(await readlink(`/proc/${name}/ns/net`))) result.push({ pid: Number(name), kind: 'current_network_namespace' });
      for (const fd of await readdir(`/proc/${name}/fd`)) {
        try { if (targets.has(await readlink(`/proc/${name}/fd/${fd}`))) result.push({ pid: Number(name), kind: 'namespace_descriptor', fd: Number(fd) }); }
        catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; }
      }
    } catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; }
  }
  return result;
}
async function stopGroup(receipt) {
  const leader = await processIdentity(receipt.pid);
  if (leader) assert.deepEqual(leader, receipt, 'Owned forwarder PID identity changed');
  if (!(await members(receipt)).length) return;
  process.kill(-receipt.pid, 'SIGTERM');
  for (let index = 0; index < 100 && (await members(receipt)).length; index++) await delay(25);
  if ((await members(receipt)).length) process.kill(-receipt.pid, 'SIGKILL');
  for (let index = 0; index < 100 && (await members(receipt)).length; index++) await delay(25);
  assert.equal((await members(receipt)).length, 0, 'Owned forwarder group still exists');
}
async function validateOwnedVm(plan, expected) {
  assert.equal(process.platform, 'linux'); assert.equal(process.getuid(), 0);
  await validateControl(plan, expected);
  assert.equal(await realpath(plan.guest), plan.guest);
  assert.equal((await lstat(plan.guest)).isDirectory(), true);
  const uid = Number(command(plan.commands.preflight.find(item => item.id === 'fixture-user')).trim());
  assert.ok(Number.isInteger(uid) && uid > 0); assert.equal((await lstat(plan.guest)).uid, uid);
}
function captureRoot(plan) {
  const row = {};
  for (const spec of plan.commands.rootEvidence) {
    const startedAtMs = Number(process.hrtime.bigint() / 1_000_000n);
    row[spec.id] = JSON.parse(command(spec));
    if (spec.id === 'addresses') row.addressSample = { startedAtMs, endedAtMs: Number(process.hrtime.bigint() / 1_000_000n) };
  }
  row.node = JSON.parse(command(plan.commands.rootNodeEvidence));
  return row;
}
async function capture(plan, state) {
  const evidence = { owner: plan.owner, root: { before: state.rootBefore, after: captureRoot(plan) }, namespaces: {} };
  for (const role of ['runtime', 'tls']) {
    const path = `/run/netns/${plan.namespaces[role]}`;
    await sameIdentity(path, state.namespaces[role]);
    const row = { name: plan.namespaces[role], identity: state.namespaces[role] };
    for (const spec of plan.commands.evidence.filter(item => item.id.startsWith(`${role}-`))) row[spec.id.slice(role.length + 1)] = JSON.parse(command(spec));
    row.node = JSON.parse(command(plan.commands.nodeEvidence.find(item => item.id === role)));
    const ids = command(plan.commands.processEvidence.find(item => item.id === role)).trim().split(/\s+/u).filter(Boolean).map(Number);
    assert.ok(ids.length <= 256);
    row.processes = (await Promise.all(ids.map(processIdentity))).filter(Boolean);
    evidence.namespaces[role] = row;
  }
  evidence.forwarders = await captureForwarders(plan, state);
  evidence.verification = verifyCloudLinuxNetworkEvidence(plan, evidence);
  return evidence;
}

async function prepare(plan, expected) {
  await validateOwnedVm(plan, expected);
  for (const path of [plan.network, plan.sockets, plan.resolverDirectory, ...Object.values(plan.namespaces).map(name => `/run/netns/${name}`)]) assert.ok(await absent(path), 'Fixture network path already exists');
  for (const name of Object.values(plan.interfaces)) {
    const all = JSON.parse(command(plan.commands.preflight.find(item => item.id === 'root-links')));
    assert.ok(all.every(link => link.ifname !== name), 'Fixture veth name already exists');
  }
  const rootBefore = captureRoot(plan); verifyRootSnapshots(plan, { before: rootBefore, after: rootBefore });
  await mkdir(plan.network, { mode: 0o700 });
  const state = { schemaVersion: 1, config: plan.config, status: 'preparing', namespaces: {}, processes: [], sockets: {}, files: {}, pending: null, rootBefore };
  await save(plan, state);
  try {
    state.pending = { phase: 'prepare', id: 'socket-directory', path: plan.sockets }; await save(plan, state);
    await mkdir(plan.sockets, { mode: 0o700 }); state.socketDirectory = await identity(plan.sockets); state.pending = null; await save(plan, state);
    state.pending = { phase: 'prepare', id: 'resolver-directory', path: plan.resolverDirectory }; await save(plan, state);
    await mkdir(plan.resolverDirectory, { mode: 0o755 }); state.resolverDirectory = await identity(plan.resolverDirectory); state.pending = null; await save(plan, state);
    for (const [name, content] of [['hosts', plan.hosts], ['resolv.conf', plan.resolver]]) {
      const path = join(plan.resolverDirectory, name); state.pending = { phase: 'prepare', id: 'resolver-file', path }; await save(plan, state);
      await writeFile(path, content, { flag: 'wx', mode: 0o644 });
      state.files[path] = { ...await identity(path), sha256: hash(content) };
      state.pending = null; await save(plan, state);
    }
    await save(plan, state);
    for (const spec of plan.commands.prepare) {
      state.pending = { phase: 'prepare', id: spec.id, command: spec }; await save(plan, state); command(spec);
      if (spec.id.startsWith('namespace-')) {
        const role = spec.id.slice('namespace-'.length); state.namespaces[role] = await identity(`/run/netns/${plan.namespaces[role]}`);
      }
      state.pending = null; await save(plan, state);
    }
    state.topology = await capture(plan, state); await save(plan, state);
    const rootNamespace = await readlink('/proc/self/ns/net');
    for (const spec of plan.forwarders) {
      state.pending = { phase: 'prepare', id: spec.id, command: { file: spec.file, args: spec.args } }; await save(plan, state);
      const child = spawn(spec.file, spec.args, { env: environment, stdio: 'ignore', detached: true });
      let spawnFailed = false; child.once('error', () => { spawnFailed = true; }); child.unref();
      assert.ok(child.pid);
      const expected = spec.namespace === 'root' ? rootNamespace : `net:[${state.namespaces[spec.namespace].ino}]`;
      let receipt;
      for (let index = 0; index < 100; index++) {
        assert.equal(spawnFailed, false, 'Fixture forwarder failed to spawn');
        const current = await processIdentity(child.pid);
        if (current?.namespace === expected && current.group === child.pid && current.session === child.pid) { receipt = current; break; }
        await delay(25);
      }
      assert.ok(receipt, 'Fixture forwarder identity was not observed');
      state.processes.push({ id: spec.id, receipt }); await save(plan, state);
      if (spec.socket) {
        for (let index = 0; index < 100 && await absent(spec.socket); index++) await delay(25);
        assert.equal((await lstat(spec.socket)).isSocket(), true);
        state.sockets[spec.socket] = await identity(spec.socket); await save(plan, state);
      }
      if (spec.listener) {
        let listener;
        for (let index = 0; index < 100; index++) {
          listener = await listenerIdentity(child.pid, spec.listener);
          if (listener) break;
          await delay(25);
        }
        assert.ok(listener, 'Owned forwarder did not hold the exact listener');
        state.processes.at(-1).listener = listener; await save(plan, state);
      }
      state.pending = null; await save(plan, state);
    }
    await delay(100);
    for (const item of state.processes) assert.deepEqual(await processIdentity(item.receipt.pid), item.receipt, 'Fixture forwarder exited during startup');
    state.status = 'prepared'; state.topology = await capture(plan, state); await save(plan, state);
    return { status: 'prepared', owner: plan.owner, plan, evidence: state.topology, processes: state.processes };
  } catch (error) {
    state.failure = { phase: 'prepare', message: error instanceof Error ? error.message.slice(0, 1024) : 'Fixture preparation refused' };
    state.status = 'operator_required'; await save(plan, state);
    return { status: 'operator_required', owner: plan.owner, reason: 'Preparation incomplete; retain journal and exact resource identities', journal: join(plan.network, 'state.json'), pending: state.pending, failure: state.failure };
  }
}

async function loadState(plan) {
  await privateRootDirectory(plan.network);
  const stat = await lstat(join(plan.network, 'state.json'));
  assert.equal(stat.uid, 0); assert.equal(stat.mode & 0o777, 0o600);
  const state = await boundedJson(join(plan.network, 'state.json'));
  assert.deepEqual(state.config, plan.config); assert.equal(state.schemaVersion, 1);
  assert.equal(state.status, 'prepared', 'Incomplete preparation requires operator review'); assert.equal(state.pending, null);
  return state;
}
async function cleanup(plan, state) {
  try {
    await capture(plan, state);
    const groups = new Set(state.processes.map(item => item.receipt.pid));
    for (const role of ['runtime', 'tls']) {
      const ids = command(plan.commands.processEvidence.find(item => item.id === role)).trim().split(/\s+/u).filter(Boolean).map(Number);
      for (const pid of ids) { const row = await processIdentity(pid); assert.ok(row && groups.has(row.group), 'Runtime or an unowned process is still in the network namespace'); }
    }
    state.status = 'cleaning'; state.cleanupReceipts = { groups: [], sockets: {}, kernelSockets: {} }; await save(plan, state);
    for (const item of state.processes.toReversed()) {
      state.pending = { phase: 'cleanup', id: item.id, receipt: item.receipt }; await save(plan, state);
      await stopGroup(item.receipt); state.cleanupReceipts.groups.push(item.id); state.pending = null; await save(plan, state);
    }
    for (const spec of plan.commands.processEvidence) assert.equal(command(spec).trim(), '', 'Namespace retains a process');
    for (const spec of plan.commands.cleanupSocketEvidence) {
      const observed = JSON.parse(command(spec)); assert.deepEqual(observed, { tcp: [], unix: [] }, 'Owned kernel listener or socket remains'); state.cleanupReceipts.kernelSockets[spec.id] = observed;
    }
    await sameIdentity(plan.sockets, state.socketDirectory); await privateRootDirectory(plan.sockets);
    for (const [path, wanted] of Object.entries(state.sockets)) {
      let current = null;
      if (!(await absent(path))) { assert.equal((await lstat(path)).isSocket(), true); current = { ...await identity(path), kind: 'socket' }; }
      const decision = verifyCloudLinuxNetworkSocketRemoval(wanted, current);
      state.pending = { phase: 'cleanup', id: 'socket', path, recorded: wanted }; await save(plan, state);
      if (decision.action === 'remove_owned_socket') await unlink(path);
      assert.ok(await absent(path)); state.cleanupReceipts.sockets[path] = decision.action; state.pending = null; await save(plan, state);
    }
    state.pending = { phase: 'cleanup', id: 'socket-directory', path: plan.sockets, recorded: state.socketDirectory }; await save(plan, state);
    await sameIdentity(plan.sockets, state.socketDirectory); await rmdir(plan.sockets); state.pending = null; await save(plan, state);
    for (const [path, wanted] of Object.entries(state.files)) {
      const { sha256, ...metadata } = wanted; await sameIdentity(path, metadata); assert.equal(hash(await readFile(path)), sha256);
      state.pending = { phase: 'cleanup', id: 'resolver-file', path, recorded: wanted }; await save(plan, state);
      await unlink(path); state.pending = null; await save(plan, state);
    }
    state.pending = { phase: 'cleanup', id: 'resolver-directory', path: plan.resolverDirectory, recorded: state.resolverDirectory }; await save(plan, state);
    await sameIdentity(plan.resolverDirectory, state.resolverDirectory); await rmdir(plan.resolverDirectory); state.pending = null; await save(plan, state);
    for (const spec of plan.commands.cleanup) {
      if (spec.id === 'delete-veth') {
        const now = JSON.parse(command(plan.commands.cleanupCheck));
        const recorded = state.topology.namespaces.runtime.links.find(link => link.ifname === plan.interfaces.runtime);
        assert.equal(now[0].ifindex, recorded.ifindex); assert.equal(now[0].ifalias, recorded.ifalias);
      } else {
        const role = spec.id === 'delete-tls' ? 'tls' : 'runtime'; await sameIdentity(`/run/netns/${plan.namespaces[role]}`, state.namespaces[role]);
      }
      state.pending = { phase: 'cleanup', id: spec.id, command: spec }; await save(plan, state); command(spec); state.pending = null; await save(plan, state);
    }
    for (const name of Object.values(plan.namespaces)) assert.ok(await absent(`/run/netns/${name}`));
    for (const item of state.processes) assert.equal((await members(item.receipt)).length, 0);
    state.cleanupReceipts.namespaceReferences = await namespaceReferences(state.namespaces); assert.deepEqual(state.cleanupReceipts.namespaceReferences, [], 'Owned namespace retains a process or descriptor');
    assert.ok(await absent(plan.sockets) && await absent(plan.resolverDirectory));
    state.rootAfterCleanup = captureRoot(plan); verifyRootSnapshots(plan, { before: state.rootBefore, after: state.rootAfterCleanup });
    state.status = 'cleaned'; await save(plan, state);
    return { status: 'cleaned', owner: plan.owner, namespacesAbsent: true, namespaceReferencesAbsent: true, forwarderGroupsAbsent: true, kernelListenersAbsent: true, socketsRemoved: true, socketDirectoryAbsent: true, resolverFilesRemoved: true, rootNamespaceUnchanged: true, journalRetained: true, receipts: state.cleanupReceipts };
  } catch (error) {
    state.failure = { phase: 'cleanup', message: error instanceof Error ? error.message.slice(0, 1024) : 'Fixture cleanup refused' }; state.status = 'operator_required'; await save(plan, state);
    return { status: 'operator_required', owner: plan.owner, reason: 'Cleanup incomplete; retain journal and exact resource identities', journal: join(plan.network, 'state.json'), pending: state.pending, failure: state.failure, receipts: state.cleanupReceipts ?? null };
  }
}

async function main() {
  const args = process.argv.slice(2);
  assert.equal(args.length, 8); assert.equal(args[0], '--phase'); assert.equal(args[2], '--config'); assert.equal(args[4], '--helper-sha256'); assert.equal(args[6], '--config-sha256');
  const phase = args[1]; assert.ok(['plan', 'prepare', 'evidence', 'cleanup'].includes(phase));
  assert.equal(process.platform, 'linux'); assert.equal(process.getuid(), 0);
  const match = /^\/var\/lib\/momo-h5-control\/([a-f0-9-]{36})\/network-config\.json$/u.exec(args[3]); assert.ok(match && uuid.test(match[1]));
  const expected = { helperSha256: args[5], configSha256: args[7] };
  assert.ok(sha256.test(expected.helperSha256) && sha256.test(expected.configSha256));
  await captureControlInputs(controlLayout(match[1]), expected);
  const config = checkedConfig(await boundedJson(args[3])), plan = buildCloudLinuxNetworkPlan(config);
  assert.equal(args[3], plan.configFile);
  await validateOwnedVm(plan, expected);
  if (phase === 'plan') return plan;
  if (phase === 'prepare') return prepare(plan, expected);
  const state = await loadState(plan);
  return phase === 'evidence' ? { status: 'observed', owner: plan.owner, evidence: await capture(plan, state), processes: state.processes } : cleanup(plan, state);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(value => { console.log(JSON.stringify(value)); if (value.status === 'operator_required') process.exitCode = 1; }, () => {
    console.log(JSON.stringify({ status: 'operator_required', reason: 'Network fixture phase refused; retain owned journal for review' })); process.exitCode = 1;
  });
}
