import ctypes
import os
import pathlib
import re
import select
import signal
import subprocess
import sys
import time
import json


class OwnedChildren:
    def __init__(self, subreap):
        self.subreap = subreap
        if subreap:
            assert sys.platform == 'linux'
            libc = ctypes.CDLL(None, use_errno=True)
            # Linux PR_SET_CHILD_SUBREAPER adopts Chromium descendants across process groups.
            if libc.prctl(36, 1, 0, 0, 0) != 0:
                raise OSError(ctypes.get_errno(), 'Could not enable the browser subreaper')
            self.children_file = pathlib.Path(f'/proc/self/task/{os.getpid()}/children')

    def reaped(self, child):
        if child.poll() is None:
            return False
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            return True
        return False

    def send(self, child, how):
        if not self.subreap:
            if child.poll() is None:
                child.send_signal(how)
            return
        # A sole reaper keeps direct/adopted PIDs from being reused while addressing them.
        ids = self.children_file.read_text(encoding='ascii').split()
        assert len(ids) <= 256
        for raw in ids:
            target = int(raw)
            assert target > 1 and target != os.getpid()
            try:
                os.kill(target, how)
            except ProcessLookupError:
                pass


def supervise(owner, attempt, command, env, cwd, subreap=True):
    children = OwnedChildren(subreap)
    identity = {'version': 1, 'owner': owner, 'attempt': attempt, 'supervisorPid': os.getpid()}
    requested = False

    def cancel(*_):
        nonlocal requested
        requested = True

    for event in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(event, cancel)

    def interrupted(wait):
        if select.select([sys.stdin], [], [], wait)[0]:
            os.read(sys.stdin.fileno(), 4096)
            cancel()
        return requested

    print(json.dumps({**identity, 'phase': 'started'}), flush=True)
    child = None
    deadline = time.monotonic() + 210
    try:
        if not interrupted(0):
            child = subprocess.Popen(command, cwd=cwd, env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                     stderr=sys.stderr, close_fds=True, start_new_session=True)
            while child.poll() is None and not requested and time.monotonic() < deadline:
                interrupted(0.05)
            if child.poll() is None:
                cancel()
    finally:
        if child is not None:
            term_until = time.monotonic() + 3
            stop_at = term_until + 6
            while not children.reaped(child):
                now = time.monotonic()
                if now >= stop_at:
                    raise RuntimeError('Owned browser child reaping unconfirmed')
                children.send(child, signal.SIGTERM if now < term_until else signal.SIGKILL)
                time.sleep(0.05)
    report = {**identity, 'phase': 'stopped', 'browserPid': child.pid if child else None,
              'exitCode': child.returncode if child else -15, 'cancelled': requested, 'childrenReaped': True}
    print(json.dumps(report), flush=True)
    return report


def browser_case(guest, home, args, env):
    os.umask(0o077)
    home.mkdir(mode=0o700)
    evidence = home / 'evidence'
    evidence.mkdir(mode=0o700)
    (home / 'tmp').mkdir(mode=0o700)
    nss = home / '.pki/nssdb'
    nss.mkdir(mode=0o700, parents=True)
    support = guest / 'package/h5-fixture'
    db = f'sql:{nss}'
    certutil = ['/usr/bin/certutil', '-d', db]
    subprocess.run([*certutil, '-N', '--empty-password'], check=True, timeout=15, stdout=subprocess.DEVNULL)
    subprocess.run([*certutil, '-A', '-n', 'momo-cloud-fixture', '-t', 'C,,', '-i', str(support / 'ca.pem')],
                   check=True, timeout=15, stdout=subprocess.DEVNULL)
    manifest = json.loads((guest / 'manifest.json').read_text(encoding='utf8'))
    assert manifest['owner'] == guest.name.removeprefix('momo-h5-')
    manifest['evidenceDirectory'] = str(evidence)
    manifest['browserAttempt'] = home.name.removeprefix('browser-')
    case_manifest = home / 'manifest.json'
    with case_manifest.open('x', encoding='utf8') as file:
        json.dump(manifest, file)
    command = ['/usr/local/bin/node', str(support / 'cloud-home-browser-qa.mjs'), '--manifest', str(case_manifest), *args]
    os.execve(command[0], command, env)


def main():
    worker = sys.argv[1:2] == ['--worker']
    offset = 2 if worker else 1
    owner, attempt, *case = sys.argv[offset:]
    for value in (owner, attempt):
        assert re.fullmatch(r'[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}', value)
    assert len(case) == 4 and case[0] == '--role' and case[1] in {'home', 'team'} and case[2] == '--runtime-pid'
    assert re.fullmatch(r'[1-9][0-9]{0,9}', case[3]) and int(case[3]) > 1
    assert sys.platform == 'linux' and os.getuid() != 0
    guest = pathlib.Path(f'/opt/momo-h5-{owner}')
    home = guest / f'browser-{attempt}'
    private = pathlib.Path('/tmp/momo-h5-browser')
    env = {'PATH': '/usr/local/bin:/usr/bin:/bin', 'LANG': 'C', 'HOME': str(home), 'TMPDIR': str(home / 'tmp'),
           'MOMO_CLOUD_BROWSER_HOME': str(home), 'MOMO_VERIFY_PLAYWRIGHT': str(private / 'node_modules/playwright/index.mjs'),
           'PLAYWRIGHT_BROWSERS_PATH': str(private / 'browsers')}
    if worker:
        browser_case(guest, home, case, env)
    else:
        command = [sys.executable, '-I', '-B', __file__, '--worker', owner, attempt, *case]
        supervise(owner, attempt, command, env, str(guest))


if __name__ == '__main__':
    main()
