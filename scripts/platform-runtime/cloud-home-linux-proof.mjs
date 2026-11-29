import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readlink, readdir, lstat, opendir, open, realpath } from 'node:fs/promises';
import { request } from 'node:https';

const args = process.argv.slice(2);
assert.equal(process.platform, 'linux'); assert.equal(process.getuid(), 0);
const [phase, owner, rawPid, rawPort, role, originalJson] = args;
assert.ok(['tunnel', 'runtime', 'absent', 'tunnel-absent'].includes(phase)); assert.match(owner, /^[a-f0-9-]{36}$/u);
assert.equal(args.length, ['runtime', 'tunnel-absent'].includes(phase) ? 6 : 5);
assert.ok(['home', 'team', 'none'].includes(role));
const pid = Number(rawPid), port = Number(rawPort);
assert.ok(Number.isSafeInteger(pid) && pid > 1 && Number.isInteger(port) && port > 1024 && port <= 65535);
const control = `/var/lib/momo-h5-control/${owner}`, config = JSON.parse(await readFile(`${control}/network-config.json`, 'utf8'));
assert.equal(config.owner, owner);
async function identity(value) {
  try {
    const raw = await readFile(`/proc/${value}/stat`, 'utf8'), fields = raw.slice(raw.lastIndexOf(')') + 2).split(/\s+/u);
    return { pid: value, ppid: Number(fields[1]), group: Number(fields[2]), session: Number(fields[3]), startTime: fields[19], namespace: await readlink(`/proc/${value}/ns/net`), executable: await readlink(`/proc/${value}/exe`) };
  } catch (error) { if (['ENOENT', 'ESRCH'].includes(error.code)) return null; throw error; }
}
async function ancestry(value, namespace) {
  const chain = []; let current = await identity(value); assert.ok(current);
  for (let index = 0; current && current.pid > 1 && index < 12; index++) {
    assert.equal(current.namespace, namespace); chain.push(current); current = await identity(current.ppid);
  }
  assert.equal(current?.pid, 1, 'SSH ancestry is incomplete');
  return chain;
}
async function pidAbsent(value) {
  try {
    const stat = await lstat(`/proc/${value}`);
    assert.equal(stat.isDirectory(), true, 'Unexpected process path kind');
    return false;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
}
const digest = value => createHash('sha256').update(value).digest('hex');
const pidValue = value => Number.isSafeInteger(value) && value > 1;
const positiveDecimal = value => typeof value === 'string' && /^[1-9]\d{0,29}$/u.test(value);
const nonnegativeDecimal = value => value === '0' || positiveDecimal(value);
const basicIdentity = value => ({ pid: value.pid, ppid: value.ppid, group: value.group, session: value.session, startTime: value.startTime });
async function strictIdentity(value) {
  const raw = await readFile(`/proc/${value}/stat`, 'utf8');
  assert.ok(raw.startsWith(`${value} (`) && raw.lastIndexOf(')') > raw.indexOf('('), 'Process stat identity is incomplete');
  const fields = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/u);
  assert.ok(fields.length >= 20 && /^[A-Za-z]$/u.test(fields[0]) && nonnegativeDecimal(fields[19]), 'Process stat fields are incomplete');
  for (const index of [1, 2, 3]) assert.ok(/^\d+$/u.test(fields[index]) && Number.isSafeInteger(Number(fields[index])), 'Process stat number is invalid');
  return { pid: value, ppid: Number(fields[1]), group: Number(fields[2]), session: Number(fields[3]), startTime: fields[19] };
}
async function processCensus() {
  const names = (await readdir('/proc')).filter(name => /^[1-9]\d*$/u.test(name)).sort((a, b) => Number(a) - Number(b));
  assert.ok(names.length > 0 && names.length <= 2048 && names.includes(String(process.pid)), 'Process census is incomplete or exceeds its bound');
  const processes = []; let descriptorCount = 0;
  for (const name of names) {
    const value = Number(name); assert.ok(Number.isSafeInteger(value));
    const before = await strictIdentity(value), descriptors = [], directory = await opendir(`/proc/${value}/fd`);
    let count = 0;
    try {
      for (let entry = await directory.read(); entry; entry = await directory.read()) {
        assert.ok(/^(?:0|[1-9]\d*)$/u.test(entry.name) && Number.isSafeInteger(Number(entry.name)), 'Descriptor identity is invalid');
        assert.ok(++count <= 1024 && ++descriptorCount <= 32768, 'Descriptor census exceeds its bound');
        const target = await readlink(`/proc/${value}/fd/${entry.name}`);
        assert.ok(typeof target === 'string' && target.length <= 4096, 'Descriptor observation is incomplete');
        const match = /^socket:\[([1-9]\d{0,29})\]$/u.exec(target);
        if (match) descriptors.push({ fd: Number(entry.name), inode: match[1] });
      }
    } finally { await directory.close(); }
    assert.deepEqual(await strictIdentity(value), before, 'Process identity changed during census');
    processes.push({ ...before, sockets: descriptors.sort((a, b) => a.fd - b.fd) });
  }
  assert.deepEqual((await readdir('/proc')).filter(name => /^[1-9]\d*$/u.test(name)).sort((a, b) => Number(a) - Number(b)), names, 'Process census changed');
  return processes;
}
async function rootTcpTables() {
  const result = [];
  for (const [family, width] of [['tcp', 8], ['tcp6', 32]]) {
    const lines = (await readFile(`/proc/self/net/${family}`, 'utf8')).trim().split('\n');
    assert.match(lines.shift(), /local_address.*inode/u);
    assert.ok(lines.length <= 32768, 'Socket table exceeds its bound');
    for (const line of lines) {
      const fields = line.trim().split(/\s+/u), local = fields[1]?.split(':');
      assert.ok(fields.length >= 10 && local.length === 2 && new RegExp(`^[a-fA-F0-9]{${width}}$`, 'u').test(local[0]) && /^[a-fA-F0-9]{4}$/u.test(local[1]) && /^[a-fA-F0-9]{2}$/u.test(fields[3]) && /^\d{1,30}$/u.test(fields[9]), 'Socket table is incomplete');
      result.push({ family, host: local[0].toUpperCase(), port: parseInt(local[1], 16), state: fields[3].toUpperCase(), inode: fields[9] });
    }
  }
  return result.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}
async function lifetimeObservation() {
  const namespace = await readlink('/proc/self/ns/net'); assert.match(namespace, /^net:\[[1-9]\d*\]$/u);
  const before = await rootTcpTables(), first = await processCensus(), second = await processCensus(), after = await rootTcpTables();
  assert.equal(digest(JSON.stringify(first)), digest(JSON.stringify(second)), 'Process or descriptor census changed');
  assert.equal(digest(JSON.stringify(before)), digest(JSON.stringify(after)), 'Root socket tables changed');
  assert.equal(await readlink('/proc/self/ns/net'), namespace, 'Observer namespace changed');
  return { namespace, processes: second, tables: after };
}
function listenerScope(listeners) {
  assert.ok(Array.isArray(listeners) && listeners.length > 0 && listeners.length <= 32);
  assert.notEqual(config.edgePort, port);
  for (const expected of [config.edgePort, port]) assert.ok(listeners.some(value => value.state === '0A' && value.local?.host === '127.0.0.1' && value.local.port === expected && positiveDecimal(value.inode) && pidValue(value.pid)), 'Original reverse listener identity is incomplete');
  return new Set(listeners.filter(value => value.state === '0A' && value.local?.host === '127.0.0.1' && [config.edgePort, port].includes(value.local.port)).map(value => value.inode));
}
async function tunnelLifetime(chain, listeners) {
  const observerChain = await ancestry(process.pid, await readlink('/proc/self/ns/net'));
  const observed = await lifetimeObservation(), processes = new Map(observed.processes.map(value => [value.pid, value]));
  const isSsh = value => /\/sshd(?:-session)?$/u.test(value.executable);
  const sharedIndex = chain.findIndex(value => isSsh(value) && observerChain.some(observer => ['pid', 'ppid', 'group', 'session', 'startTime', 'namespace', 'executable'].every(key => observer[key] === value[key])));
  assert.ok(sharedIndex > 0 && chain.slice(0, sharedIndex).some(isSsh), 'Dedicated SSH session cannot be separated from shared ancestry');
  const sharedPids = chain.slice(sharedIndex).map(value => value.pid), shared = new Set(sharedPids);
  const sessionId = chain[0].session, sessionLeader = processes.get(sessionId);
  assert.ok(pidValue(sessionId) && sessionLeader && chain.slice(0, sharedIndex).some(value => value.pid === sessionId), 'Original session leader is not dedicated');
  for (const value of [...chain, ...observerChain]) { assert.deepEqual(basicIdentity(processes.get(value.pid)), basicIdentity(value)); assert.deepEqual(await identity(value.pid), value); assert.equal(value.namespace, observed.namespace); }
  const session = observed.processes.filter(value => value.session === sessionId);
  assert.ok(session.every(value => BigInt(value.startTime) >= BigInt(sessionLeader.startTime)), 'Session identity is inconsistent');
  const dedicatedPids = [...new Set([...chain.slice(0, sharedIndex).map(value => value.pid), ...session.map(value => value.pid)])].sort((a, b) => a - b);
  assert.ok(dedicatedPids.every(value => !shared.has(value) && value !== process.pid));
  const dedicated = dedicatedPids.map(value => basicIdentity(processes.get(value))), selected = new Set(dedicatedPids), required = listenerScope(listeners);
  const socketDescriptors = dedicatedPids.flatMap(value => processes.get(value).sockets.map(socket => ({ pid: value, startTime: processes.get(value).startTime, ...socket })));
  assert.ok(socketDescriptors.length <= 2048, 'Original descriptor inventory exceeds its bound');
  const inodes = [...new Set(socketDescriptors.map(value => value.inode))].sort(), exclusiveSocketInodes = [], sharedSocketInodes = [];
  for (const inode of inodes) {
    const outside = observed.processes.filter(value => !selected.has(value.pid) && value.sockets.some(socket => socket.inode === inode));
    assert.ok(outside.every(value => shared.has(value.pid)), 'Original descriptor has an unknown external holder');
    if (outside.length) { assert.equal(required.has(inode), false, 'Reverse listener belongs to shared ancestry'); sharedSocketInodes.push(inode); }
    else exclusiveSocketInodes.push(inode);
  }
  for (const inode of required) assert.ok(exclusiveSocketInodes.includes(inode), 'Reverse listener has no dedicated descriptor');
  assert.ok(listeners.every(value => !required.has(value.inode) || selected.has(value.pid)), 'Reverse listener owner is not dedicated');
  return { version: 1, rootNamespace: observed.namespace, sharedPids, sessionId, sessionLeader: basicIdentity(sessionLeader), dedicated, sessionMembers: session.map(value => value.pid), socketDescriptors, exclusiveSocketInodes, sharedSocketInodes };
}
function originalLifetime(original, anchorPid = pid) {
  assert.equal(original.owner, owner); assert.equal(original.anchor?.pid, anchorPid); assert.equal(original.tls?.owner, owner); assert.equal(original.tls?.status, 200); assert.equal(original.tls?.tlsAuthorized, true);
  const lifetime = original.lifetime; assert.equal(lifetime?.version, 1); assert.equal(original.anchor.namespace, lifetime.rootNamespace);
  assert.match(lifetime.rootNamespace, /^net:\[[1-9]\d*\]$/u);
  for (const name of ['sharedPids', 'dedicated', 'sessionMembers', 'socketDescriptors', 'exclusiveSocketInodes', 'sharedSocketInodes']) assert.ok(Array.isArray(lifetime[name]) && lifetime[name].length <= 2048);
  const dedicated = new Map();
  for (const value of lifetime.dedicated) {
    assert.ok(pidValue(value.pid) && value.pid !== process.pid && !dedicated.has(value.pid) && nonnegativeDecimal(value.startTime));
    for (const name of ['ppid', 'group', 'session']) assert.ok(Number.isSafeInteger(value[name]) && value[name] >= 0);
    dedicated.set(value.pid, value);
  }
  assert.ok(dedicated.has(anchorPid) && lifetime.sharedPids.length > 0 && lifetime.sharedPids.every(value => pidValue(value) && !dedicated.has(value)));
  assert.ok(pidValue(lifetime.sessionId) && lifetime.sessionLeader?.pid === lifetime.sessionId && dedicated.has(lifetime.sessionId));
  assert.deepEqual(basicIdentity(lifetime.sessionLeader), basicIdentity(dedicated.get(lifetime.sessionId)));
  assert.deepEqual(basicIdentity(original.anchor), basicIdentity(dedicated.get(anchorPid)));
  assert.equal(original.anchor.session, lifetime.sessionId);
  assert.deepEqual(lifetime.sessionMembers, lifetime.dedicated.filter(value => value.session === lifetime.sessionId).map(value => value.pid));
  const exclusive = lifetime.exclusiveSocketInodes, shared = lifetime.sharedSocketInodes;
  assert.ok(exclusive.length > 0 && [...exclusive, ...shared].every(positiveDecimal) && new Set([...exclusive, ...shared]).size === exclusive.length + shared.length);
  for (const value of lifetime.socketDescriptors) assert.ok(dedicated.has(value.pid) && dedicated.get(value.pid).startTime === value.startTime && Number.isSafeInteger(value.fd) && value.fd >= 0 && [...exclusive, ...shared].includes(value.inode));
  assert.deepEqual([...new Set(lifetime.socketDescriptors.map(value => value.inode))].sort(), [...exclusive, ...shared].sort());
  for (const inode of listenerScope(original.listeners)) assert.ok(exclusive.includes(inode) && original.listeners.filter(value => value.inode === inode).every(value => dedicated.has(value.pid) && lifetime.socketDescriptors.some(socket => socket.pid === value.pid && socket.inode === inode)), 'Original listener is not bound to a dedicated descriptor');
  return lifetime;
}
async function tunnelAbsence() {
  assert.equal(role, 'none'); assert.ok(typeof originalJson === 'string' && Buffer.byteLength(originalJson) <= 131072, 'Original readiness receipt exceeds its bound');
  const lifetime = originalLifetime(JSON.parse(originalJson));
  for (const value of lifetime.dedicated) assert.equal(await pidAbsent(value.pid), true, 'Original dedicated PID is still present or reused');
  const observed = await lifetimeObservation(); assert.equal(observed.namespace, lifetime.rootNamespace);
  const inodes = new Set(lifetime.exclusiveSocketInodes), dedicated = new Set(lifetime.dedicated.map(value => value.pid));
  assert.ok(observed.processes.every(value => !dedicated.has(value.pid) && value.session !== lifetime.sessionId), 'Original SSH session remains');
  assert.ok(observed.processes.every(value => value.sockets.every(socket => !inodes.has(socket.inode))), 'Original descriptor remains');
  assert.ok(observed.tables.every(value => !inodes.has(value.inode) && !(value.state === '0A' && [config.edgePort, port].includes(value.port))), 'Original socket or overlapping listener remains');
  for (const value of lifetime.dedicated) assert.equal(await pidAbsent(value.pid), true, 'Original dedicated PID became present or reused');
  return { owner, pid, readinessSha256: digest(originalJson), absent: true, sessionAbsent: true, descriptorsAbsent: true, listenersAbsent: true, complete: true };
}
async function sockets(value) {
  const result = [];
  for (const fd of await readdir(`/proc/${value}/fd`)) {
    try { const match = /^socket:\[(\d+)\]$/u.exec(await readlink(`/proc/${value}/fd/${fd}`)); if (match) result.push(match[1]); }
    catch (error) { if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error; }
  }
  return result;
}
const decode = value => { const [host, rawPort] = value.split(':'); return { host: host.match(/../gu).reverse().map(part => parseInt(part, 16)).join('.'), port: parseInt(rawPort, 16) }; };
async function tcpTable(value) {
  return (await readFile(`/proc/${value}/net/tcp`, 'utf8')).trim().split('\n').slice(1).map(line => line.trim().split(/\s+/u))
    .map(row => ({ local: decode(row[1]), peer: decode(row[2]), state: row[3], inode: row[9] }));
}
async function tcp(value) {
  const owned = new Set(await sockets(value));
  return (await tcpTable(value)).filter(row => owned.has(row.inode)).map(row => ({ ...row, pid: value }));
}
async function tunnelReceipt() {
  const rootNamespace = await readlink('/proc/self/ns/net'), chain = await ancestry(pid, rootNamespace);
  const ssh = chain.filter(value => /\/sshd(?:-session)?$/u.test(value.executable)); assert.ok(ssh.length > 0);
  const listeners = (await Promise.all(ssh.map(value => tcp(value.pid)))).flat();
  for (const expected of [config.edgePort, port]) assert.ok(listeners.some(value => value.state === '0A' && value.local.host === '127.0.0.1' && value.local.port === expected), 'Reverse listener must belong to this SSH session ancestry');
  const relay = `relay-${owner}.homes.example.test`;
  const ca = await readFile(`${control}/ca.pem`);
  let probeTimeout;
  const { observed, local, remote } = await new Promise((resolve, reject) => {
    const call = request({ hostname: '127.0.0.1', port: config.edgePort, servername: relay, path: `/_momo-fixture/${owner}/identity`,
      ca, rejectUnauthorized: true, agent: false, headers: { host: `${relay}:${config.edgePort}`, connection: 'close' } }, response => {
      const socket = response.socket;
      const local = address(socket.localAddress, socket.localPort), remote = address(socket.remoteAddress, socket.remotePort);
      const tlsAuthorized = socket.authorized;
      let receipt, text = '';
      socket.once('close', hadError => {
        if (hadError || !receipt) reject(new Error('Fixture TLS identity socket closed before verification'));
        else resolve({ observed: receipt, local, remote });
      });
      response.on('data', bytes => {
        text += bytes;
        if (text.length > 4096) call.destroy(new Error('Oversized fixture identity'));
      });
      response.once('error', reject);
      response.once('end', () => {
        try {
          assert.equal(response.statusCode, 200);
          assert.equal(tlsAuthorized, true);
          assert.ok(sameAddress(remote, address('127.0.0.1', config.edgePort)) && local.host === '127.0.0.1'
            && Number.isInteger(local.port) && local.port > 1024 && local.port <= 65535 && local.port !== remote.port, 'Identity probe must use the dedicated IPv4 loopback listener');
          const value = JSON.parse(text);
          assert.equal(value.owner, owner);
          assert.equal(value.fixtureKind, 'momo.cloud-home');
          receipt = { status: response.statusCode, owner: value.owner, tlsAuthorized };
        } catch (error) {
          reject(error);
          call.destroy();
        }
      });
    });
    probeTimeout = setTimeout(() => {
      const error = new Error('Fixture TLS identity timed out');
      call.destroy(error);
      reject(error);
    }, 5000);
    call.once('error', reject).end();
  }).finally(() => clearTimeout(probeTimeout));
  const releaseDeadline = performance.now() + 2000;
  while ((await tcpTable('self')).some(row => reciprocal(row, { local, peer: remote }) && positiveDecimal(row.inode))) {
    assert.ok(performance.now() < releaseDeadline, 'SSH identity probe socket is still held');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const selected = listeners.filter(value => [config.edgePort, port].includes(value.local.port));
  return { owner, anchor: chain[0], chain, listeners: selected, tls: observed, lifetime: await tunnelLifetime(chain, selected) };
}
const address = (host, port) => ({ host, port });
const sameAddress = (a, b) => a.host === b.host && a.port === b.port;
const reciprocal = (a, b) => sameAddress(a.local, b.peer) && sameAddress(a.peer, b.local);
const active = row => row.state === '01' && positiveDecimal(row.inode);
function one(rows, message) { assert.equal(rows.length, 1, message); return rows[0]; }
const unixFlags = ['-H', '-n', '-x', '-a'];
const unixOptions = { encoding: 'utf8', timeout: 2000, maxBuffer: 1024 * 1024 };
function parseUnixTable(text) {
  return text.split('\n').flatMap(line => {
    const [kind, state, , , path, inode, , peer] = line.trim().split(/\s+/u);
    return kind === 'u_str' && positiveDecimal(inode) && nonnegativeDecimal(peer) ? [{ state, path, inode, peer }] : [];
  });
}
function unixTable(suffix) {
  return parseUnixTable(execFileSync('/usr/bin/ss', [...unixFlags, '-N', `momo-h5-${owner}-${suffix}`], unixOptions));
}
async function runtimeDescendants(runtime) {
  const pending = [runtime], seen = new Set([runtime.pid]);
  const descendants = [];
  for (const parent of pending) {
    const task = `/proc/${parent.pid}/task`;
    try {
      if (!await identity(parent.pid)) continue;
      assert.deepEqual(await identity(parent.pid), parent, 'Runtime descendant changed');
      const threads = await readdir(task);
      assert.ok(threads.length <= 128 && threads.every(positiveDecimal), 'Runtime thread inventory exceeds its bound');
      const children = new Set();
      for (const thread of threads) {
        try {
          const text = (await readFile(`${task}/${thread}/children`, 'utf8')).trim();
          assert.ok(text.length <= 2048, 'Runtime child inventory exceeds its bound');
          for (const child of text ? text.split(/\s+/u) : []) {
            assert.ok(positiveDecimal(child) && pidValue(Number(child)));
            children.add(Number(child));
          }
        } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error; }
      }
      for (const child of children) {
        assert.ok(!seen.has(child) && seen.size < 129, 'Runtime descendant inventory exceeds its bound');
        seen.add(child);
        const candidate = await identity(child);
        if (!candidate) continue;
        assert.equal(candidate.ppid, parent.pid, 'Process is not a child of the recorded runtime tree');
        assert.ok(BigInt(candidate.startTime) >= BigInt(parent.startTime), 'Runtime descendant predates its parent');
        pending.push(candidate);
        descendants.push(candidate);
      }
    } catch (error) { if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error; }
  }
  return descendants;
}
async function sandboxUnix(candidate) {
  assert.deepEqual(await identity(candidate.pid), candidate, 'Sandbox identity changed before observation');
  const namespace = await open(`/proc/${candidate.pid}/ns/net`, 'r');
  try {
    const pinned = await namespace.stat({ bigint: true });
    assert.equal(`net:[${pinned.ino}]`, candidate.namespace, 'Pinned sandbox namespace changed');
    const result = spawnSync('/usr/bin/nsenter', ['--net=/proc/self/fd/3', '--', '/usr/bin/ss', ...unixFlags],
      { ...unixOptions, stdio: ['ignore', 'pipe', 'pipe', namespace.fd] });
    assert.ifError(result.error);
    assert.equal(result.status, 0, 'Sandbox Unix socket observation failed');
    assert.equal(result.stderr, '', 'Sandbox Unix socket observation was incomplete');
    assert.deepEqual(await identity(candidate.pid), candidate, 'Sandbox identity changed during observation');
    return parseUnixTable(result.stdout);
  } finally { await namespace.close(); }
}
async function runtimeUnixConnection(runtime, kind, ownsAccepted, outerNamespaces) {
  const sandboxes = new Map();
  for (const child of await runtimeDescendants(runtime)) {
    if (outerNamespaces.has(child.namespace)) continue;
    assert.match(child.namespace, /^net:\[[1-9]\d*\]$/u);
    if (!sandboxes.has(child.namespace)) sandboxes.set(child.namespace, []);
    sandboxes.get(child.namespace).push(child);
  }
  assert.ok(sandboxes.size <= 8, 'Too many sandbox namespaces for the fixture');
  const connections = [];
  for (const members of sandboxes.values()) {
    // Linux 6.8 indexes both Unix stream endpoints in the namespace of the connecting socket.
    const rows = await sandboxUnix(members[0]);
    for (const accepted of rows.filter(row => ownsAccepted(row, kind, 'ESTAB'))) {
      const client = one(rows.filter(row => row.state === 'ESTAB' && row.inode === accepted.peer && row.peer === accepted.inode), 'Sandbox socket endpoints must be reciprocal');
      for (const sandbox of members) {
        if (!await identity(sandbox.pid)) continue;
        assert.deepEqual(await identity(sandbox.pid), sandbox, 'Sandbox socket owner changed');
        if ((await sockets(sandbox.pid)).includes(client.inode)) connections.push({ kind, accepted, client, sandbox });
      }
    }
  }
  return one(connections, `Expected one active ${kind} connection to the owned sandbox`);
}
async function forwarder(state, id, namespace) {
  const { receipt } = one(state.processes.filter(item => item.id === id), `Expected one ${id} leader`);
  assert.ok(pidValue(receipt.pid));
  const leader = await identity(receipt.pid);
  assert.ok(leader && leader.namespace === namespace, 'Forwarder process or namespace changed');
  assert.equal(leader.executable, await realpath('/usr/bin/socat'), 'Forwarder executable changed');
  for (const key of ['pid', 'group', 'session', 'startTime', 'namespace']) assert.equal(leader[key], receipt[key], `Forwarder ${key} changed`);
  const children = (await readFile(`/proc/${leader.pid}/task/${leader.pid}/children`, 'utf8')).trim();
  assert.ok(children.length <= 2048, 'Forwarder child set exceeds its bound');
  const ids = children ? children.split(/\s+/u).map(Number) : [];
  assert.ok(ids.every(pidValue) && new Set(ids).size === ids.length);
  const connections = await Promise.all(ids.map(async id => {
    const child = await identity(id);
    assert.ok(child && child.ppid === leader.pid && child.group === leader.group && child.session === leader.session && child.namespace === namespace
      && child.executable === leader.executable && BigInt(child.startTime) >= BigInt(leader.startTime), 'Connection handler changed');
    return { child, tcp: await tcp(id), fds: await sockets(id) };
  }));
  return connections;
}
function modelIdentity(model) {
  const protocolPath = { openrouter: 'openrouter/v1/chat/completions', openai: 'openai/v1/responses', anthropic: 'anthropic/v1/messages' };
  assert.ok(Object.hasOwn(protocolPath, model.provider));
  assert.equal(model.path, `/api/cloud/momo/v1/gateway/fixture-${role}/${protocolPath[model.provider]}`);
  assert.match(model.momoRequestId, /^[a-f0-9-]{36}$/u);
  assert.match(model.nativeRequestId, /^[A-Za-z0-9_-]{1,96}$/u);
  assert.ok(['TLSv1.2', 'TLSv1.3'].includes(model.tlsProtocol));
  assert.equal(model.loopback.localPort, config.edgePort);
  assert.ok(Number.isInteger(model.loopback.peerPort) && model.loopback.peerPort > 1024 && model.loopback.peerPort <= 65535);
}
async function runtimeReceipt() {
  assert.notEqual(role, 'none');
  assert.ok(typeof originalJson === 'string' && Buffer.byteLength(originalJson) <= 132096);
  const { anchorPid, readiness, model } = JSON.parse(originalJson);
  modelIdentity(model);
  const lifetime = originalLifetime(readiness, anchorPid);
  assert.equal(lifetime.rootNamespace, await readlink('/proc/self/ns/net'));
  const state = JSON.parse(await readFile(`${control}/network/state.json`, 'utf8'));
  assert.equal(state.status, 'prepared'); assert.deepEqual(state.config, config);
  const runtimeNamespace = `net:[${state.namespaces.runtime.ino}]`, tlsNamespace = `net:[${state.namespaces.tls.ino}]`;
  assert.equal(new Set([lifetime.rootNamespace, runtimeNamespace, tlsNamespace]).size, 3);
  const runtime = await identity(pid); assert.ok(runtime && runtime.namespace === runtimeNamespace);
  const socketPaths = [];
  for (const [path, wanted] of Object.entries(state.sockets)) {
    const stat = await lstat(path, { bigint: true }); assert.equal(stat.isSocket(), true);
    const observed = { dev: String(stat.dev), ino: String(stat.ino), uid: Number(stat.uid), mode: Number(stat.mode & 0o777n) };
    assert.deepEqual(observed, wanted); socketPaths.push({ path, ...observed });
  }
  const bridgePath = `/run/momo-h5-${owner}/tls.sock`;
  assert.ok(Object.hasOwn(state.sockets, bridgePath), 'Owned TLS Unix listener receipt is missing');
  const runtimeSockets = unixTable('r'), runtimeFds = await sockets(pid);
  const ownedUnix = (row, name, expectedState) => row.state === expectedState && row.path === `/opt/momo-h5-${owner}/${role}/box/${name}.sock` && runtimeFds.includes(row.inode);
  const gate = one(runtimeSockets.filter(row => ownedUnix(row, 'egress', 'LISTEN')), 'Expected one packaged egress listener');
  const runtimeEntry = model.provider === 'openrouter' ? { kind: 'in-process' } : await runtimeUnixConnection(runtime,
    model.provider === 'openai' ? 'egress' : 'broker', ownedUnix, new Set([lifetime.rootNamespace, runtimeNamespace, tlsNamespace]));

  const out = one((await tcp(pid)).filter(row => active(row) && row.local.host === '11.77.0.1' && sameAddress(row.peer, address('11.77.0.2', config.edgePort))), 'Expected one active runtime TLS socket');
  const peer = one((await forwarder(state, 'tls-peer', tlsNamespace)).flatMap(value => value.tcp.filter(row => active(row) && reciprocal(row, out)).map(socket => ({ ...value, socket }))), 'TLS peer must own the reciprocal runtime socket');
  const tlsUnix = unixTable('t');
  const peerUnix = one(tlsUnix.filter(row => row.state === 'ESTAB' && peer.fds.includes(row.inode) && positiveDecimal(row.peer)), 'Expected one active TLS peer Unix socket');
  const rootUnix = one(tlsUnix.filter(row => row.state === 'ESTAB' && row.path === bridgePath && row.inode === peerUnix.peer && row.peer === peerUnix.inode), 'TLS bridge Unix endpoints must be reciprocal');
  const root = one((await forwarder(state, 'tls-root', lifetime.rootNamespace)).filter(value => value.fds.includes(rootUnix.inode)), 'TLS bridge Unix endpoint must belong to the recorded forwarder');
  const loopback = address('127.0.0.1', config.edgePort);
  const rootOut = one(root.tcp.filter(row => active(row) && row.local.host === '127.0.0.1' && sameAddress(row.peer, loopback)), 'TLS bridge must connect to the reverse TLS listener');
  const sshRows = (await tcpTable('self')).filter(row => active(row) && sameAddress(row.local, loopback));
  const sshIn = one(sshRows, 'Expected one active TLS channel on the dedicated SSH reverse listener');
  assert.ok(reciprocal(rootOut, sshIn), 'Reverse listener must own the reciprocal TLS bridge socket');
  const reverseOwner = one(readiness.listeners.filter(row => sameAddress(row.local, loopback)), 'Expected one recorded reverse TLS listener');
  const sshProcess = await identity(reverseOwner.pid), tunnelAnchor = await identity(anchorPid);
  assert.ok(sshProcess && /\/sshd(?:-session)?$/u.test(sshProcess.executable) && sshProcess.namespace === lifetime.rootNamespace);
  assert.deepEqual(basicIdentity(sshProcess), basicIdentity(lifetime.dedicated.find(row => row.pid === sshProcess.pid)), 'Dedicated SSH owner changed');
  assert.deepEqual(tunnelAnchor, readiness.anchor, 'Dedicated SSH anchor changed');
  const sshSockets = await tcp(sshProcess.pid);
  assert.ok(sshSockets.some(row => row.inode === reverseOwner.inode && row.state === '0A' && sameAddress(row.local, loopback)), 'Original reverse listener changed');
  assert.ok(sshSockets.some(row => row.inode === sshIn.inode && active(row) && reciprocal(row, rootOut)), 'Active channel does not belong to the dedicated SSH listener');
  const identities = [runtime, peer.child, root.child, sshProcess, tunnelAnchor];
  if (runtimeEntry.sandbox) {
    assert.ok((await sockets(runtime.pid)).includes(runtimeEntry.accepted.inode), 'Runtime lost the accepted sandbox socket');
    assert.ok((await sockets(runtimeEntry.sandbox.pid)).includes(runtimeEntry.client.inode), 'Sandbox lost the connecting socket');
    identities.push(runtimeEntry.sandbox);
  }
  for (const before of identities) assert.deepEqual(await identity(before.pid), before, 'Transport identity changed during observation');
  return { owner, runtime, gate, runtimeEntry, model, socketPaths, ssh: { anchorPid, pid: sshProcess.pid, readinessSha256: digest(JSON.stringify(readiness)) },
    hops: [{ kind: 'runtime-tcp', from: out, to: peer.socket }, { kind: 'tls-unix', from: peerUnix, to: rootUnix }, { kind: 'reverse-tcp', from: rootOut, to: { ...sshIn, pid: sshProcess.pid } }], payloadObserved: false };
}
const result = phase === 'tunnel' ? await tunnelReceipt() : phase === 'runtime' ? await runtimeReceipt() : phase === 'tunnel-absent' ? await tunnelAbsence() : { owner, pid, absent: await pidAbsent(pid) };
if (phase === 'absent') assert.equal(result.absent, true);
if (phase === 'tunnel') assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 131072, 'Original readiness receipt exceeds its bound');
console.log(JSON.stringify(result));
