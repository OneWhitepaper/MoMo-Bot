import argparse
from pathlib import Path, PurePosixPath
from hashlib import sha256
import gzip, json, os, re, shutil, subprocess, tarfile, tempfile, time, uuid

FLEET_RUNTIME_LOCK='momo-fleet-runtime-lock.json'
TARGET_NODE='v24.19.0'
NODE_INSTALL='/work/installed/runtime/node'
NATIVE_PATH='payload/node_modules/momobot/dist-server/native/fleet-store/linux-arm64-gnu/fleet-store.node'

parser=argparse.ArgumentParser()
parser.add_argument('phase',choices=['resolve','replay','target'])
parser.add_argument('--archive',required=True)
parser.add_argument('--archive-sha256',required=True)
parser.add_argument('--image',required=True)
parser.add_argument('--endpoint',required=True)
parser.add_argument('--output',required=True)
parser.add_argument('--locked-source')
parser.add_argument('--replay-source')
parser.add_argument('--fleet',action='store_true')
args=parser.parse_args()
assert re.fullmatch(r'[a-f0-9]{64}',args.archive_sha256)
assert re.fullmatch(r'sha256:[a-f0-9]{64}',args.image)
assert args.endpoint.startswith('unix:///')
if args.phase=='target' and args.fleet and not (args.locked_source and args.replay_source):
    parser.error('Fleet target requires --locked-source and --replay-source')
if args.phase=='replay' and not args.locked_source:
    parser.error('Replay requires --locked-source')
if (args.replay_source and (args.phase!='target' or not args.fleet)
        or args.locked_source and (args.phase=='resolve' or args.phase=='target' and not args.fleet)):
    parser.error('Unexpected evidence directory')
source=Path(__file__).resolve().parent
out=Path(args.output)
assert out.is_absolute() and not out.exists()
owner=str(uuid.uuid4())
base=['/usr/local/bin/docker','-H',args.endpoint]
controller_digest=sha256(Path(__file__).read_bytes()).hexdigest()
record={'phase':args.phase,'owner':owner,'name':'momo-linux-offline-'+args.phase+'-'+owner,'containerId':None,'commands':[],'image':args.image,'controllerSha256':controller_digest,'failure':None,'cleanup':{}}
docker_config=out/'docker-config'
docker_env={'PATH':'/usr/bin:/bin','HOME':str(docker_config),'DOCKER_CONFIG':str(docker_config)}

def save():
    (out/'execution.json').write_text(json.dumps(record,indent=2)+'\n')

def command(name,arguments,timeout=30):
    entry={'name':name,'argv':base+arguments}; record['commands'].append(entry); save()
    result=subprocess.run(base+arguments,text=True,capture_output=True,timeout=timeout,env=docker_env)
    entry.update({'exit':result.returncode,'stdout':result.stdout,'stderr':result.stderr}); save()
    return result

def identity(name):
    result=command(name,['inspect',record['containerId']]); assert result.returncode==0,result.stderr
    value=json.loads(result.stdout)[0]
    assert value['Id']==record['containerId'] and value['Name']=='/'+record['name']
    assert value['Config']['Labels']['momo.offline.owner']==owner and value['Config']['Labels']['momo.offline.phase']==args.phase
    return value

def deterministic_archive(directory, destination):
    with destination.open('xb') as target:
        with gzip.GzipFile(filename='',mode='wb',fileobj=target,mtime=0,compresslevel=9) as gz:
            with tarfile.open(fileobj=gz,mode='w',format=tarfile.PAX_FORMAT) as tar:
                for path in [directory]+sorted(directory.rglob('*')):
                    st=path.lstat(); assert path.is_dir() or path.is_file()
                    assert not path.is_symlink() and (path.is_dir() or st.st_nlink==1)
                    name='momo-linux-arm64'+('/'+str(path.relative_to(directory)) if path!=directory else '')
                    info=tarfile.TarInfo(name);info.uid=info.gid=0;info.uname=info.gname='';info.mtime=0;info.mode=st.st_mode&0o777
                    if path.is_dir():info.type=tarfile.DIRTYPE;tar.addfile(info)
                    else:
                        info.size=st.st_size
                        with path.open('rb') as data:tar.addfile(info,data)
    return {'path':str(destination),'bytes':destination.stat().st_size,'sha256':sha256(destination.read_bytes()).hexdigest()}

def digest(path):
    result=sha256()
    with path.open('rb') as data:
        for block in iter(lambda: data.read(2*1024**2),b''):result.update(block)
    return result.hexdigest()

def publish_json(path, value):
    temporary=path.with_name('.'+path.name+'.tmp')
    with temporary.open('x') as output:
        output.write(json.dumps(value,indent=2)+'\n'); output.flush(); os.fsync(output.fileno())
    os.replace(temporary,path)

def clean_receipt(value):
    cleanup=value['cleanup']
    container=value.get('containerId')
    return (value.get('failure') is None and value.get('isolationVerified') is True and value.get('archiveUnchanged') is True
        and isinstance(container,str) and re.fullmatch(r'[a-f0-9]{64}',container) is not None
        and cleanup.get('error') is None and cleanup.get('inputAbsenceErrno')==2 and cleanup.get('containerRemoved') is True
        and cleanup.get('terminal',{}).get('Running') is False and cleanup['terminal'].get('ExitCode')==0)

def phase_evidence(path, expected):
    directory=Path(path)
    assert directory.is_absolute() and directory.resolve(strict=True)==directory and directory.is_dir(), 'Invalid evidence directory'
    summary_path=directory/'summary.json'; execution_path=directory/'execution.json'
    summary_bytes=summary_path.read_bytes(); execution_bytes=execution_path.read_bytes()
    summary=json.loads(summary_bytes); execution=json.loads(execution_bytes)
    assert summary['phase']==execution['phase']==expected and summary['image']==execution['image']==args.image, 'Evidence phase or image mismatch'
    assert execution['controllerSha256']==controller_digest and clean_receipt(execution), 'Incomplete exact fixture cleanup evidence'
    assert summary['archiveSha256']==execution['archiveSha256']==execution['inputFiles']['candidate.tgz']['sha256'], 'Evidence input archive mismatch'
    assert execution['inputFiles']['linux-offline-core.mjs']['sha256']==digest(source/'linux-offline-core.mjs'), 'Evidence verifier mismatch'
    assert summary['qualification']=='unqualified_candidate', 'Expected candidate evidence'
    seal={'summarySha256':sha256(summary_bytes).hexdigest(),'executionSha256':sha256(execution_bytes).hexdigest(),'owner':execution['owner'],'containerId':execution['containerId']}
    return directory,summary,seal

def validate_candidate(directory, summary):
    artifact=summary['artifact']
    path=Path(artifact['path'])
    assert path.parent==directory and path.resolve(strict=True)==path and path.is_file(), 'Unexpected candidate artifact path'
    assert path.stat().st_size==artifact['bytes'] and digest(path)==artifact['sha256'], 'Candidate artifact changed'
    return path

archive=Path(args.archive)
assert archive.is_absolute() and archive.is_file() and digest(archive)==args.archive_sha256, 'Wrong input archive digest'
record['archiveSha256']=args.archive_sha256
previous=None; resolved=None; replayed=None
if args.phase=='replay' and args.fleet:
    resolved=phase_evidence(args.locked_source,'resolve')
    validate_candidate(*resolved[:2])
if args.phase=='target' and args.fleet:
    resolved=phase_evidence(args.locked_source,'resolve'); replayed=phase_evidence(args.replay_source,'replay')
    resolve_dir,resolve_summary,resolve_seal=resolved
    replay_dir,replay_summary,replay_seal=replayed
    assert resolve_dir!=replay_dir and resolve_seal['owner']!=replay_seal['owner'] and resolve_seal['containerId']!=replay_seal['containerId'], 'Build phases must use separate fixtures'
    assert replay_summary['resolveEvidence']==resolve_seal, 'Replay refers to a different resolve run'
    for key in ('archiveSha256','lockSha256','manifestSha256','nodeSha256','fleetRecipeSha256','fleetBuild','fleetNative','candidate'):
        assert resolve_summary[key]==replay_summary[key], 'Replay evidence differs: '+key
    assert replay_summary['reproducesArtifactSha256']==args.archive_sha256, 'Target is not the replayed artifact'
    resolve_artifact=validate_candidate(resolve_dir,resolve_summary); replay_artifact=validate_candidate(replay_dir,replay_summary)
    assert resolve_summary['artifact']['sha256']==replay_summary['artifact']['sha256']==args.archive_sha256
    assert resolve_artifact.stat().st_size==replay_artifact.stat().st_size==archive.stat().st_size
    assert replay_summary['candidate']['sha256']==args.archive_sha256 and replay_summary['candidate']['bytes']==archive.stat().st_size

staged={}
files=[]
if args.phase!='target':
    package=None
    with tarfile.open(archive) as tar:
        for item in tar.getmembers():
            assert item.isfile() and item.name.startswith('package/') and '..' not in PurePosixPath(item.name).parts
            name=item.name[len('package/'):];assert name and not name.startswith('/')
            data=tar.extractfile(item).read();files.append({'path':name,'bytes':len(data),'sha256':sha256(data).hexdigest()})
            if name=='package.json':
                package=json.loads(data)
                staged['application-package.json']=data
            if name==FLEET_RUNTIME_LOCK:
                assert item.size<=8*1024**2, 'Fleet source runtime lock is too large'
                staged[FLEET_RUNTIME_LOCK]=data
    assert len({entry['path'] for entry in files})==len(files)
    staged['application-files.json']=(json.dumps(files,separators=(',',':'))+'\n').encode()
spec={'mode':args.phase,'archiveSha256':args.archive_sha256,'image':args.image,'nodeVersion':TARGET_NODE}
if args.phase!='target':
    assert package and (('momoFleetSource' in package or 'momoFleetBuild' in package)==args.fleet),'Archive does not match Fleet build selection'
    spec['version']=package['version']
    if args.fleet:
        spec['fleet']=True
        spec['controllerSha256']=controller_digest
        assert package.get('momoFleetBuild') and FLEET_RUNTIME_LOCK in staged, 'Missing Fleet build provenance or archive-borne runtime lock'
        assert sha256(staged[FLEET_RUNTIME_LOCK]).hexdigest()==package['momoFleetBuild']['runtimeLockSha256'], 'Fleet source runtime lock digest mismatch'
if args.phase=='replay':
    locked=Path(args.locked_source); previous=resolved[1] if resolved else json.loads((locked/'summary.json').read_text())
    assert previous['phase']=='resolve' and previous['archiveSha256']==args.archive_sha256 and previous['image']==args.image
    for name, key in [('package-lock.json','lockSha256'),('cache.tgz','cacheSha256')]:
        data=(locked/'result'/name).read_bytes(); assert sha256(data).hexdigest()==previous[key]
        staged[name]=data;spec[key]=previous[key]
    with tarfile.open(locked/'result/cache.tgz') as tar:
        for item in tar.getmembers(): assert (item.isfile() or item.isdir()) and not item.name.startswith('/') and '..' not in PurePosixPath(item.name).parts
if args.phase=='target':
    spec['deliverySha256']=args.archive_sha256
    if args.fleet: spec['fleet']=True
script_names=['linux-offline-core.mjs','linux-offline-install.mjs', 'linux-offline-target.mjs' if args.phase=='target' else 'linux-offline-build.mjs']
out.mkdir(mode=0o700)
docker_config.mkdir(mode=0o700)
inputs=Path(tempfile.mkdtemp(prefix='momo-linux-offline-'+args.phase+'-',dir='/private/tmp')); inputs.chmod(0o755)
record['inputs']=str(inputs)
(out/'sources').mkdir()
shutil.copyfile(archive,inputs/'candidate.tgz')
for name in script_names:
    staged[name]=(source/name).read_bytes();(out/'sources'/name).write_bytes(staged[name])
staged['spec.json']=(json.dumps(spec,indent=2)+'\n').encode();staged['.owner']=(owner+'\n').encode()
for name,data in staged.items():(inputs/name).write_bytes(data)
record['inputFiles']={p.name:{'bytes':p.stat().st_size,'sha256':sha256(p.read_bytes()).hexdigest()} for p in inputs.iterdir()}
assert record['inputFiles']['candidate.tgz']['sha256']==args.archive_sha256,'Archive changed during preparation'
for p in inputs.iterdir():p.chmod(0o444)
save()
network='bridge' if args.phase=='resolve' else 'none'
worker='linux-offline-target.mjs' if args.phase=='target' else 'linux-offline-build.mjs'
env={'HOME':'/work/home','XDG_CONFIG_HOME':'/work/config','XDG_CACHE_HOME':'/work/cache','XDG_DATA_HOME':'/work/data','PATH':'/usr/local/bin:/usr/bin:/bin','NPM_CONFIG_USERCONFIG':'/work/empty.npmrc','NPM_CONFIG_GLOBALCONFIG':'/work/empty-global.npmrc','NPM_CONFIG_CACHE':'/work/cache','NPM_CONFIG_REGISTRY':'https://registry.npmjs.org/','NPM_CONFIG_IGNORE_SCRIPTS':'true','NPM_CONFIG_AUDIT':'false','NPM_CONFIG_FUND':'false','NPM_CONFIG_UPDATE_NOTIFIER':'false','NPM_CONFIG_FETCH_RETRIES':'0'}
create=['create','--pull=never','--name',record['name'],'--label','momo.offline.owner='+owner,'--label','momo.offline.phase='+args.phase,'--network',network,'--ipc','private','--user','10001:10001','--read-only','--cap-drop','ALL','--security-opt','no-new-privileges:true','--pids-limit','128','--memory','2g','--cpus','2','--mount','type=bind,src='+str(inputs)+',dst=/input,readonly','--tmpfs','/work:rw,nosuid,nodev,'+('exec,' if args.phase=='target' else '')+'size=1610612736,mode=0700,uid=10001,gid=10001','--tmpfs','/tmp:rw,nosuid,nodev,noexec,size=67108864,mode=1777','--workdir','/work']
for name,value in env.items():create+=['--env',name+'='+value]
create+=['--entrypoint','/usr/local/bin/node',args.image,'/input/'+worker]
record['createArguments']=base+create;save()
summary=None; release=None; create_attempted=False
try:
    image=command('image-inspect',['image','inspect',args.image]);assert image.returncode==0,image.stderr
    image_info=json.loads(image.stdout)[0];assert image_info['Id']==args.image and image_info['Architecture']=='arm64' and image_info['Os']=='linux' and image_info['RootFS']['Layers'] and 'NODE_VERSION='+TARGET_NODE[1:] in image_info['Config']['Env']
    create_attempted=True
    created=command('create',create);assert created.returncode==0 and re.fullmatch(r'[a-f0-9]{64}',created.stdout.strip()),created.stderr
    record['containerId']=created.stdout.strip();save()
    info=identity('inspect-created');host=info['HostConfig']
    assert info['Image']==args.image and info['Config']['User']=='10001:10001' and host['NetworkMode']==network
    assert host['ReadonlyRootfs'] and not host['Privileged'] and host['CapDrop']==['ALL'] and 'no-new-privileges:true' in host['SecurityOpt']
    assert host['PidMode']=='' and host['IpcMode']=='private' and not host.get('PortBindings') and host['PidsLimit']==128 and host['Memory']==2147483648
    mounts=[m for m in info['Mounts'] if m['Type']=='bind'];assert len(mounts)==1 and mounts[0]['Source']==str(inputs) and mounts[0]['Destination']=='/input' and not mounts[0]['RW']
    assert set(host['Tmpfs'])=={'/work','/tmp'}
    record['isolationVerified']=True;save()
    started=command('start',['start',record['containerId']]);assert started.returncode==0,started.stderr
    print(json.dumps({'phase':args.phase,'containerId':record['containerId'],'network':network,'event':'started'}),flush=True)
    deadline=time.monotonic()+480;last='';result_events=[]
    while time.monotonic()<deadline:
        result=command('read-progress',['logs',record['containerId']]);assert result.returncode==0,result.stderr
        if result.stdout!=last:
            for line in result.stdout[len(last):].splitlines():
                event=json.loads(line);result_events.append(event);print(json.dumps(event),flush=True)
            last=result.stdout
        if any(event.get('ready') or event.get('failed') for event in result_events):break
        state=identity('inspect-progress')['State'];assert state['Running'],'Worker exited before a result'
        time.sleep(1)
    else:raise TimeoutError('Build worker result deadline')
    (out/'result').mkdir()
    identity('inspect-before-copy')
    export_path=out/'owned-output.tar'
    export_argv=base+['exec',record['containerId'],'/bin/tar','-C','/work/result','-cf','-','.']
    export_record={'name':'export-owned-output','argv':export_argv};record['commands'].append(export_record);save()
    with export_path.open('xb') as target:
        exported=subprocess.run(export_argv,stdout=target,stderr=subprocess.PIPE,timeout=180,env=docker_env)
    export_record.update({'exit':exported.returncode,'stderr':exported.stderr.decode(),'bytes':export_path.stat().st_size,'sha256':sha256(export_path.read_bytes()).hexdigest()});save()
    assert exported.returncode==0 and export_path.stat().st_size<=3*1024**3,export_record
    with tarfile.open(export_path) as exported_tar:
        members=exported_tar.getmembers();assert len(members)<50000
        seen=set();total=0
        for item in members:
            path=PurePosixPath(item.name);assert not path.is_absolute() and '..' not in path.parts and (item.isdir() or item.isfile())
            if str(path)=='.':assert item.isdir();continue
            assert str(path) not in seen;seen.add(str(path));total+=item.size;assert total<=3*1024**3
        for item in members:
            path=PurePosixPath(item.name)
            if str(path)=='.':continue
            target=out/'result'/str(path)
            if item.isdir():target.mkdir(parents=True,exist_ok=True);target.chmod(item.mode&0o777)
            else:
                target.parent.mkdir(parents=True,exist_ok=True)
                with target.open('xb') as output:shutil.copyfileobj(exported_tar.extractfile(item),output)
                target.chmod(item.mode&0o777)
    logs=command('final-logs',['logs',record['containerId']]);(out/'container.stdout.jsonl').write_text(logs.stdout);(out/'container.stderr.log').write_text(logs.stderr)
    assert not any(event.get('failed') for event in result_events),(out/'result/failure.json').read_text()
    if args.phase!='target':
        report=json.loads((out/'result/build-report.json').read_text())
        fleet=report.get('fleet')
        assert (fleet is not None)==args.fleet
        name='momobot-linux-arm64.tgz'
        if fleet is not None:
            assert re.fullmatch(r'\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?',report['version'])
            name=f'momobot-{report["version"]}-linux-arm64.tar.gz'
        artifact=deterministic_archive(out/'result/bundle',out/name)
        summary={'phase':args.phase,'archiveSha256':args.archive_sha256,'image':args.image,'artifact':artifact,'lockSha256':report['lockSha256'],'manifestSha256':report['manifestSha256'],'fileCount':report['fileCount'],'nodeSha256':report['nodeSha256'],'applicationFiles':report['applicationFiles']}
        if fleet is not None:
            assert report['mode']==args.phase and report['archiveSha256']==args.archive_sha256 and report['image']==args.image
            assert report['fleetBuild']['sourceCommit']==fleet['sourceCommit'] and report['fleetNative']['path']==NATIVE_PATH
            candidate={**fleet,'version':report['version'],'architecture':'arm64','bytes':artifact['bytes'],'sha256':artifact['sha256']}
            summary.update({'qualification':'unqualified_candidate','fleetRecipeSha256':report['fleetRecipeSha256'],'fleetBuild':report['fleetBuild'],
                'fleetNative':report['fleetNative'],'candidate':candidate})
        if args.phase=='resolve':summary['cacheSha256']=sha256((out/'result/cache.tgz').read_bytes()).hexdigest()
        else:
            assert artifact['sha256']==previous['artifact']['sha256'],'Replayed artifact bytes differ'
            summary['reproducesArtifactSha256']=previous['artifact']['sha256']
            if resolved: summary['resolveEvidence']=resolved[2]
    else:
        report=json.loads((out/'result/target-report.json').read_text());assert report['status']=='passed',report
        summary={'phase':args.phase,'deliverySha256':args.archive_sha256,'image':args.image,'target':report}
        if resolved:
            candidate=replay_summary['candidate']; manifest=report['manifest']; metadata=manifest['metadata']
            fleet={key:candidate[key] for key in ('sourceCommit','buildId','dataSchema','readableSchemas')}
            assert manifest['sha256']==replay_summary['manifestSha256'] and manifest['files']==replay_summary['fileCount'], 'Target manifest differs from replay'
            assert metadata['fleet']==fleet and metadata['fleetRecipeSha256']==replay_summary['fleetRecipeSha256'], 'Target Fleet identity differs from replay'
            assert (metadata['version']==candidate['version'] and metadata['architecture']==candidate['architecture'] and metadata['image']==args.image
                and metadata['archiveSha256']==replay_summary['archiveSha256'] and metadata['lockSha256']==replay_summary['lockSha256']
                and metadata['nodeVersion']==TARGET_NODE), 'Target metadata differs from replay'
            native=replay_summary['fleetNative']
            assert report['fleetNative']=={'origin':'/work/installed/'+NATIVE_PATH,'sha256':native['sha256'],'bytes':native['bytes'],
                'execPath':NODE_INSTALL,'nodeVersion':TARGET_NODE,'snapshotExport':True}, 'Target add-on binds different bytes'
            assert report['dependencies']['execPath']==NODE_INSTALL and report['dependencies']['node']==TARGET_NODE, 'Target did not use bundled Node'
            checks={entry['name']:entry['passed'] for entry in report['checks']}
            assert len(checks)==len(report['checks']) and all(value is True for value in checks.values())
            assert {'installed server local health','owned runtime and listener stopped','installed payload unchanged after use',
                'bundled Node loaded the exact installed Fleet addon'}.issubset(checks), 'Missing target verification checks'
            assert report['cleanup']['processes'] and not report['cleanup']['errors'] and all(item['closed'] is True for item in report['cleanup']['processes']), 'Target process cleanup is incomplete'
            filename=replay_artifact.name
            assert filename==f'momobot-{candidate["version"]}-linux-arm64.tar.gz'
            release={**candidate,'url':f'https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v{candidate["version"]}/{filename}'}
            summary.update({'qualification':'qualified_local','resolveEvidence':resolve_seal,'replayEvidence':replay_seal})
except BaseException as error:
    record['failure']={'type':type(error).__name__,'message':str(error)};save()
finally:
    if record['containerId']:
        try:
            info=identity('inspect-before-stop')
            if info['State']['Running']:
                stopped=command('stop-owned',['stop','--time','5',record['containerId']],20);assert stopped.returncode==0,stopped.stderr
            info=identity('inspect-terminal');assert not info['State']['Running'];record['cleanup']['terminal']=info['State']
            removed=command('remove-owned',['rm',record['containerId']]);assert removed.returncode==0 and removed.stdout.strip()==record['containerId']
            missing=command('inspect-removed',['inspect',record['containerId']]);cid=record['containerId']
            assert missing.returncode==1 and missing.stdout=='[]\n' and missing.stderr in ['error: no such object: '+cid+'\n','Error: No such object: '+cid+'\n','Error response from daemon: No such container: '+cid+'\n'],missing.stderr
            record['cleanup']['containerRemoved']=True
        except Exception as error:record['cleanup']['error']={'type':type(error).__name__,'message':str(error)}
    elif create_attempted:record['cleanup']['unresolvedCreate']=True
    if record['cleanup'].get('containerRemoved') or not create_attempted:
        try:
            assert inputs.is_dir() and not inputs.is_symlink() and (inputs/'.owner').read_text().strip()==owner
            assert set(p.name for p in inputs.iterdir())==set(record['inputFiles'])
            for name,value in record['inputFiles'].items():
                p=inputs/name;assert p.is_file() and not p.is_symlink() and p.stat().st_nlink==1 and digest(p)==value['sha256']
            for name in record['inputFiles']:(inputs/name).unlink()
            inputs.rmdir()
            try:inputs.lstat()
            except FileNotFoundError as error:assert error.errno==2;record['cleanup']['inputAbsenceErrno']=2
            else:raise AssertionError('Owned input root remains')
        except Exception as error:record['cleanup']['error']={'type':type(error).__name__,'message':str(error)}
    try:record['archiveUnchanged']=digest(archive)==args.archive_sha256
    except OSError:record['archiveUnchanged']=False
    save();print(json.dumps({'event':'cleanup','phase':args.phase,'cleanup':record['cleanup'],'failure':record['failure']}),flush=True)
if not summary or not clean_receipt(record):raise SystemExit(1)
if release:
    assert phase_evidence(args.locked_source,'resolve')[2]==resolve_seal and phase_evidence(args.replay_source,'replay')[2]==replay_seal, 'Build evidence changed during target verification'
    assert len({resolve_seal['containerId'],replay_seal['containerId'],record['containerId']})==3
    summary['targetEvidence']={'executionSha256':digest(out/'execution.json'),'reportSha256':digest(out/'result/target-report.json'),
        'owner':owner,'containerId':record['containerId']}
publish_json(out/'summary.json',summary)
if release:publish_json(out/'fleet-release.json',release)
print(json.dumps({'event':'phase-result','phase':args.phase,'artifact':summary.get('artifact'),'status':'passed','qualification':summary.get('qualification')}),flush=True)
