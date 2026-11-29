import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BlockList } from 'node:net';
import { readFile } from 'node:fs/promises';
import { Script } from 'node:vm';
import { addressClass } from '../../electron/egress-addresses.mjs';
import { buildCloudLinuxNetworkPlan, verifyCloudLinuxNetworkControlEvidence, verifyCloudLinuxNetworkEvidence, verifyCloudLinuxNetworkSocketRemoval } from './cloud-home-linux-network.mjs';

const config = { version: 1, owner: '12345678-1234-4234-8234-123456789abc', vmOwner: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', edgePort: 23456 };

function evidence(plan) {
  const root = {
    addresses: [{ ifname: 'lo', addr_info: [{ family: 'inet', local: '127.0.0.1', prefixlen: 8 }] }, { ifname: 'eth0', addr_info: [{ family: 'inet', local: '10.0.2.15', prefixlen: 24 }] }],
    links: [{ ifname: 'lo', ifindex: 1, flags: ['LOOPBACK', 'UP'] }, { ifname: 'eth0', ifindex: 2, flags: ['BROADCAST', 'UP'] }],
    routes4: [{ dst: 'default', gateway: '10.0.2.2', dev: 'eth0' }, { dst: '10.0.2.0/24', dev: 'eth0', scope: 'link' }], routes6: [],
    rules4: [{ priority: 0, table: 'local' }, { priority: 32766, table: 'main' }, { priority: 32767, table: 'default' }], rules6: [{ priority: 0, table: 'local' }, { priority: 32766, table: 'main' }],
    node: { networkNamespace: 'net:[100]', addresses: ['10.0.2.15', '127.0.0.1'], ipForward: '0', ipv6Disabled: '0' },
  };
  return {
    owner: config.owner,
    root: { before: { ...root, addressSample: { startedAtMs: 10_100, endedAtMs: 10_110 } },
      after: { ...structuredClone(root), addressSample: { startedAtMs: 10_200, endedAtMs: 10_210 } } },
    namespaces: Object.fromEntries(['runtime', 'tls'].map(role => {
      const peer = role === 'runtime' ? 'tls' : 'runtime';
      return [role, {
        name: plan.namespaces[role], identity: { dev: '4', ino: role === 'runtime' ? '101' : '102' },
        addresses: [{ ifname: 'lo', addr_info: [{ family: 'inet', local: '127.0.0.1', prefixlen: 8 }] }, { ifname: plan.interfaces[role], addr_info: [{ family: 'inet', local: plan.addresses[role], prefixlen: 32 }] }],
        links: [{ ifname: 'lo', flags: ['LOOPBACK', 'UP'] }, { ifname: plan.interfaces[role], ifalias: `momo-h5:${config.owner}:${role}`, flags: ['BROADCAST', 'UP'], link_type: 'ether', ifindex: role === 'runtime' ? 10 : 11, link_index: role === 'runtime' ? 11 : 10 }],
        routes4: [{ dst: plan.addresses[peer], dev: plan.interfaces[role], scope: 'link' }, { type: 'local', dst: plan.addresses[role], dev: plan.interfaces[role], table: 'local' }, { type: 'local', dst: '127.0.0.1', dev: 'lo', table: 'local' }],
        routes6: [], rules4: [{ priority: 0, table: 'local' }, { priority: 32766, table: 'main' }, { priority: 32767, table: 'default' }], rules6: [{ priority: 0, table: 'local' }, { priority: 32766, table: 'main' }],
        routeGet: [{ dst: plan.addresses[peer], dev: plan.interfaces[role], prefsrc: plan.addresses[role] }],
        node: { networkNamespace: role === 'runtime' ? 'net:[101]' : 'net:[102]', addresses: ['127.0.0.1', plan.addresses[role]], ipForward: '0', ipv6Disabled: '1' },
      }];
    })),
  };
}

function controlEvidence(plan) {
  const helperSha256 = 'a'.repeat(64), configSha256 = 'b'.repeat(64);
  return { expected: { helperSha256, configSha256 }, value: {
    directories: plan.controlAncestors.map(path => ({ path, kind: 'directory', uid: 0, mode: path === plan.controlDirectory ? 0o700 : 0o755 })),
    helper: { path: plan.helper, kind: 'file', uid: 0, mode: 0o444, nlink: 1, sha256: helperSha256 },
    config: { path: plan.configFile, kind: 'file', uid: 0, mode: 0o600, nlink: 1, sha256: configSha256 },
    marker: { path: '/var/lib/momo-fixture-owner.json', kind: 'file', uid: 0, mode: 0o644, nlink: 1, value: { owner: config.vmOwner, purpose: 'momo-fleet-disposable-preflight' } },
  } };
}

test('the plan fixes all destinations, namespace roles, Unix bridges and the unprivileged runtime prefix', () => {
  const plan = buildCloudLinuxNetworkPlan(config);
  assert.equal(plan.guest, '/opt/momo-h5-12345678-1234-4234-8234-123456789abc');
  assert.notEqual(plan.namespaces.runtime, plan.namespaces.tls);
  assert.notEqual(plan.addresses.runtime, plan.addresses.tls);
  assert.equal(plan.relayName, 'relay-12345678-1234-4234-8234-123456789abc.homes.example.test');
  assert.deepEqual(plan.runtimePorts, { home: 18200, team: 18210 });
  assert.deepEqual(plan.runtimeLaunchPrefix, ['/usr/sbin/ip', 'netns', 'exec', plan.namespaces.runtime, '/usr/sbin/runuser', '-u', 'momofixture', '--', '/usr/local/bin/node']);
  assert.equal(plan.forwarders.length, 6);
  const upstream = plan.forwarders.find(item => item.id === 'tls-root');
  assert.equal(upstream.args.at(-1), 'TCP4:127.0.0.1:23456');
  assert.ok(plan.forwarders.every(item => !item.args.some(arg => /EXEC:|SYSTEM:/u.test(arg))));
  assert.ok(plan.commands.prepare.every(item => !item.args.includes('default') && !item.args.includes('nat')));
});

test('privileged helper, exact config and journal use a separate immutable root control tree', () => {
  const plan = buildCloudLinuxNetworkPlan(config);
  assert.equal(plan.controlDirectory, `/var/lib/momo-h5-control/${config.owner}`);
  assert.equal(plan.helper, `${plan.controlDirectory}/cloud-home-linux-network.mjs`);
  assert.equal(plan.configFile, `${plan.controlDirectory}/network-config.json`);
  assert.equal(plan.network, `${plan.controlDirectory}/network`);
  assert.deepEqual(plan.controlAncestors, ['/', '/var', '/var/lib', '/var/lib/momo-h5-control', plan.controlDirectory]);
  const { value, expected } = controlEvidence(plan);
  assert.deepEqual(verifyCloudLinuxNetworkControlEvidence(plan, value, expected), { status: 'control_verified', owner: config.owner });
});

test('root control verification rejects mutable ancestors, substituted helper/config and wrong VM marker', () => {
  const plan = buildCloudLinuxNetworkPlan(config);
  for (const mutate of [
    value => value.directories[0].uid = 501,
    value => value.directories[2].mode = 0o777,
    value => value.directories[2].mode = '755',
    value => value.directories[3].kind = 'symlink',
    value => value.directories.pop(),
    value => value.directories.at(-1).mode = 0o755,
    value => value.helper.uid = 501,
    value => value.helper.nlink = 2,
    value => value.helper.kind = 'symlink',
    value => value.helper.path = `${plan.guest}/package/h5-fixture/cloud-home-linux-network.mjs`,
    value => value.helper.sha256 = 'c'.repeat(64),
    value => value.helper.mode = 0o644,
    value => value.config.path = `${plan.guest}/network-config.json`,
    value => value.config.mode = 0o666,
    value => value.config.sha256 = 'c'.repeat(64),
    value => value.marker.uid = 501,
    value => value.marker.mode = 0o666,
    value => value.marker.value.owner = config.owner,
    value => value.marker.value.extra = true,
  ]) {
    const { value, expected } = controlEvidence(plan); mutate(value);
    assert.throws(() => verifyCloudLinuxNetworkControlEvidence(plan, value, expected));
  }
});

test('the privileged helper loads only Node built-ins and never a writable package dependency', async () => {
  const source = await readFile(new URL('./cloud-home-linux-network.mjs', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/^import .* from '([^']+)';$/gmu)].map(match => match[1]);
  assert.deepEqual(imports.sort(), ['node:assert/strict', 'node:child_process', 'node:crypto', 'node:fs/promises', 'node:path', 'node:url']);
  assert.equal(/\bimport\s*\(/u.test(source), false); assert.equal(/\brequire\s*\((?!'node:)/u.test(source), false);
});

test('cleanup accepts a recorded socket self-unlink but refuses any different present identity', () => {
  const recorded = { dev: '4', ino: '222', uid: 0, mode: 0o600 };
  assert.deepEqual(verifyCloudLinuxNetworkSocketRemoval(recorded, null), { action: 'verified_absent' });
  assert.deepEqual(verifyCloudLinuxNetworkSocketRemoval(recorded, { ...recorded, kind: 'socket' }), { action: 'remove_owned_socket' });
  for (const change of [{ ino: '223' }, { dev: '5' }, { uid: 501 }, { mode: 0o666 }, { kind: 'file' }]) {
    assert.throws(() => verifyCloudLinuxNetworkSocketRemoval(recorded, { ...recorded, kind: 'socket', ...change }));
  }
  assert.throws(() => verifyCloudLinuxNetworkSocketRemoval({ ...recorded, uid: 501 }, null));
});

test('cleanup inspects fixed owned kernel socket metadata in root and both isolated namespaces', () => {
  const plan = buildCloudLinuxNetworkPlan(config);
  assert.deepEqual(plan.commands.cleanupSocketEvidence.map(row => row.id), ['root', 'runtime', 'tls']);
  assert.equal(plan.commands.cleanupSocketEvidence[0].file, '/usr/local/bin/node');
  assert.ok(plan.commands.cleanupSocketEvidence.every(row => row.args.at(-1).includes('/proc/net/tcp') && row.args.at(-1).includes('/proc/net/unix')));
  for (const row of [...plan.commands.cleanupSocketEvidence, ...plan.commands.nodeEvidence, plan.commands.rootNodeEvidence]) assert.doesNotThrow(() => new Script(row.args.at(-1)));
});

test('root evidence reads complete interfaces, addresses, both route and rule families and Node own addresses', () => {
  const plan = buildCloudLinuxNetworkPlan(config);
  assert.deepEqual(plan.commands.rootEvidence.map(item => item.id).sort(), ['addresses', 'links', 'routes4', 'routes6', 'rules4', 'rules6']);
  assert.ok(plan.commands.rootEvidence.every(item => item.file === '/usr/sbin/ip' && !item.args.includes('-n') && !item.args.includes('exec')));
  assert.equal(plan.commands.rootNodeEvidence.file, '/usr/local/bin/node');
  assert.deepEqual(plan.commands.rootNodeEvidence.args.slice(0, 1), ['-e']);
});

test('the peer is public under the actual classifier and remains absent from runtime own addresses', () => {
  const plan = buildCloudLinuxNetworkPlan(config), own = new BlockList();
  own.addAddress(plan.addresses.runtime, 'ipv4');
  assert.equal(addressClass(plan.addresses.tls, own), 'public');
  own.addAddress(plan.addresses.tls, 'ipv4');
  assert.equal(addressClass(plan.addresses.tls, own), 'this-machine');
});

test('only the exact owned config and bounded distinct ports are accepted', () => {
  for (const change of [{ owner: '../other' }, { version: 2 }, { edgePort: 80 }, { edgePort: 18200 }, { edgePort: '23456' }, { edgePort: 65536 }, { guest: '/tmp/live' }, { command: 'sudo other' }, { vmOwner: 'bad' }]) {
    assert.throws(() => buildCloudLinuxNetworkPlan({ ...config, ...change }));
  }
});

test('evidence qualifies only the isolated peer topology and distinct actual namespace identities', () => {
  const plan = buildCloudLinuxNetworkPlan(config);
  assert.deepEqual(verifyCloudLinuxNetworkEvidence(plan, evidence(plan)), { status: 'topology_verified', owner: config.owner, runtimePeerIsOwn: false, externalRoutes: false });
});

test('a peer alias on runtime loopback, uplink or hidden default cannot receive topology verification', () => {
  const plan = buildCloudLinuxNetworkPlan(config);
  for (const mutate of [
    value => value.namespaces.runtime.node.addresses.push(plan.addresses.tls),
    value => value.namespaces.runtime.addresses[0].addr_info.push({ family: 'inet', local: plan.addresses.tls, prefixlen: 32 }),
    value => value.namespaces.runtime.routes4.push({ dst: 'default', dev: plan.interfaces.runtime, gateway: '11.77.0.254', table: '123' }),
    value => value.namespaces.tls.links.push({ ifname: 'eth0', flags: ['UP'] }),
    value => value.namespaces.runtime.routeGet[0].dev = 'lo',
    value => value.namespaces.tls.routes6.push({ dst: 'default', dev: 'eth0' }),
    value => value.namespaces.runtime.rules4.push({ priority: 2, table: '123' }),
    value => value.namespaces.runtime.node.ipForward = '1',
    value => value.namespaces.tls.node.networkNamespace = 'net:[101]',
    value => value.namespaces.runtime.links[1].ifalias = 'not-owned',
  ]) {
    const value = evidence(plan); mutate(value);
    assert.throws(() => verifyCloudLinuxNetworkEvidence(plan, value));
  }
});

test('only elapsed root IP address lease countdowns are accepted', () => {
  const plan = buildCloudLinuxNetworkPlan(config);
  const value = evidence(plan);
  value.root.before.addressSample = { startedAtMs: 10_100, endedAtMs: 10_110 };
  value.root.after.addressSample = { startedAtMs: 11_120, endedAtMs: 11_130 };
  const previous = value.root.before.addresses[1].addr_info[0];
  const current = value.root.after.addresses[1].addr_info[0];
  Object.assign(previous, { dynamic: true, preferred_life_time: 3488, valid_life_time: 3490 });
  Object.assign(current, { dynamic: true, preferred_life_time: 3487, valid_life_time: 3489 });
  assert.equal(verifyCloudLinuxNetworkEvidence(plan, value).status, 'topology_verified');
  assert.equal(current.preferred_life_time, 3487);
  const noSample = structuredClone(value);
  delete noSample.root.after.addressSample;
  assert.throws(() => verifyCloudLinuxNetworkEvidence(plan, noSample));
  const outOfOrder = structuredClone(value);
  outOfOrder.root.after.addressSample = { startedAtMs: 10_090, endedAtMs: 10_099 };
  assert.throws(() => verifyCloudLinuxNetworkEvidence(plan, outOfOrder));

  for (const change of [
    { preferred_life_time: 3490 },
    { preferred_life_time: 3485 },
    { preferred_life_time: 0 },
    { preferred_life_time: undefined },
    { valid_life_time: 0xffffffff },
    { valid_life_time: 1 },
    { valid_life_time: 3486 },
    { dynamic: false },
    { deprecated: true },
  ]) {
    const altered = structuredClone(value);
    Object.assign(altered.root.after.addresses[1].addr_info[0], change);
    assert.throws(() => verifyCloudLinuxNetworkEvidence(plan, altered));
  }
});

test('both finite lease timers must count down together within the sample window', () => {
  const plan = buildCloudLinuxNetworkPlan(config);
  const value = evidence(plan);
  value.root.before.addressSample = { startedAtMs: 10_100, endedAtMs: 10_110 };
  const previous = value.root.before.addresses[1].addr_info[0];
  const current = value.root.after.addresses[1].addr_info[0];
  Object.assign(previous, { dynamic: true, preferred_life_time: 3488, valid_life_time: 3490 });

  for (const { startedAtMs, elapsed, accepted } of [
    { startedAtMs: 10_210, elapsed: [0, 0], accepted: true },
    { startedAtMs: 10_210, elapsed: [1, 1], accepted: true },
    { startedAtMs: 10_210, elapsed: [1, 0], accepted: false },
    { startedAtMs: 10_210, elapsed: [0, 1], accepted: false },
    { startedAtMs: 60_120, elapsed: [50, 50], accepted: true },
    { startedAtMs: 60_120, elapsed: [0, 0], accepted: false },
    { startedAtMs: 60_120, elapsed: [50, 0], accepted: false },
  ]) {
    value.root.after.addressSample = { startedAtMs, endedAtMs: startedAtMs + 10 };
    Object.assign(current, { dynamic: true, preferred_life_time: 3488 - elapsed[0], valid_life_time: 3490 - elapsed[1] });
    const check = () => verifyCloudLinuxNetworkEvidence(plan, value);
    if (accepted) assert.equal(check().status, 'topology_verified');
    else assert.throws(check, /Root network address lease/u, `${startedAtMs}: ${elapsed}`);
  }
});

test('root snapshots must stay unchanged and cannot contain either fixture address or namespace', () => {
  const plan = buildCloudLinuxNetworkPlan(config);
  for (const mutate of [
    value => delete value.root,
    value => value.root.after.node.addresses.push(plan.addresses.runtime),
    value => value.root.after.links.push({ ifname: 'uplink1', ifindex: 9, flags: ['UP'] }),
    value => value.root.after.addresses[1].addr_info[0].local = '10.0.2.99',
    value => value.root.after.routes4.push({ dst: '11.0.0.0/8', dev: 'eth0' }),
    value => value.root.after.routes6.push({ dst: 'default', dev: 'eth0' }),
    value => value.root.after.rules4.push({ priority: 1, table: '123' }),
    value => value.root.after.node.networkNamespace = 'net:[99]',
    value => value.root.after.node.ipForward = '1',
    value => { value.root.before.node.addresses.push(plan.addresses.tls); value.root.after = structuredClone(value.root.before); },
    value => { value.root.before.links.push({ ifname: plan.interfaces.runtime }); value.root.after = structuredClone(value.root.before); },
    value => { value.root.before.node.networkNamespace = 'net:[101]'; value.root.after = structuredClone(value.root.before); },
  ]) {
    const value = evidence(plan); mutate(value);
    assert.throws(() => verifyCloudLinuxNetworkEvidence(plan, value));
  }
});
