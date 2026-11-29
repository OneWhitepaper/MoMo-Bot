export const rootBootstrap = `import os,sys,json,stat,hashlib,base64,pwd,re
v=json.load(sys.stdin)
assert set(v)=={'config','files'}
c=v['config']; owner=c['owner']; assert re.fullmatch('[a-f0-9-]{36}',owner)
assert set(c)=={'version','owner','vmOwner','edgePort'} and c['version']==1
def trusted(p):
 s=os.lstat(p); assert s.st_uid==0 and not stat.S_ISLNK(s.st_mode) and not(s.st_mode&0o022)
for p in ['/','/var','/var/lib']: trusted(p)
trusted('/var/lib/momo-fixture-owner.json');markerStat=os.lstat('/var/lib/momo-fixture-owner.json');assert stat.S_ISREG(markerStat.st_mode) and markerStat.st_nlink==1 and stat.S_IMODE(markerStat.st_mode) in [0o600,0o644]
assert json.load(open('/var/lib/momo-fixture-owner.json'))=={'owner':c['vmOwner'],'purpose':'momo-fleet-disposable-preflight'}
parent='/var/lib/momo-h5-control'
if not os.path.lexists(parent): os.mkdir(parent,0o700)
trusted(parent)
root=parent+'/'+owner; assert not os.path.lexists(root); os.mkdir(root,0o700); trusted(root)
allowed={'cloud-home-linux-network.mjs':0o444,'cloud-home-linux-proof.mjs':0o444,'ca.pem':0o444,'network-config.json':0o600}
assert set(v['files'])==set(allowed)
receipt={'owner':owner,'root':root,'rootInode':os.lstat(root).st_ino,'files':{}}
for name,row in v['files'].items():
 b=base64.b64decode(row['base64'],validate=True); assert hashlib.sha256(b).hexdigest()==row['sha256']
 if name=='network-config.json': assert json.loads(b)==c
 path=root+'/'+name; fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,allowed[name]); os.fchmod(fd,allowed[name])
 with os.fdopen(fd,'wb') as out: out.write(b); out.flush(); os.fsync(out.fileno())
 s=os.lstat(path); assert s.st_uid==0 and s.st_nlink==1 and stat.S_ISREG(s.st_mode); trusted(path)
 assert hashlib.sha256(open(path,'rb').read()).hexdigest()==row['sha256']; receipt['files'][name]={'sha256':row['sha256'],'inode':s.st_ino,'mode':stat.S_IMODE(s.st_mode)}
guest='/opt/momo-h5-'+owner; trusted('/opt'); assert not os.path.lexists(guest); os.mkdir(guest,0o700); os.chown(guest,pwd.getpwnam('momofixture').pw_uid,pwd.getpwnam('momofixture').pw_gid)
receipt['guestInode']=os.lstat(guest).st_ino
fd=os.open(root+'/bootstrap.json',os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600); os.write(fd,(json.dumps(receipt)+'\\n').encode()); os.fsync(fd); os.close(fd)
print(json.dumps(receipt))`;

export const rootExecute = `import os,sys,stat,hashlib,json,re
root,name,digest,configDigest=sys.argv[1:5]
assert name in ['cloud-home-linux-network.mjs','cloud-home-linux-proof.mjs']
assert re.fullmatch('/var/lib/momo-h5-control/[a-f0-9-]{36}',root)
for p in ['/','/var','/var/lib','/var/lib/momo-h5-control',root]:
 s=os.lstat(p); assert stat.S_ISDIR(s.st_mode) and s.st_uid==0 and not(s.st_mode&0o022)
for n,h,mode in [(name,digest,0o444),('network-config.json',configDigest,0o600)]:
 p=root+'/'+n;s=os.lstat(p);assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and s.st_nlink==1 and stat.S_IMODE(s.st_mode)==mode
 assert hashlib.sha256(open(p,'rb').read()).hexdigest()==h
c=json.load(open(root+'/network-config.json')); assert c['owner']==root.rsplit('/',1)[1]
marker='/var/lib/momo-fixture-owner.json';s=os.lstat(marker);assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and s.st_nlink==1 and stat.S_IMODE(s.st_mode) in [0o600,0o644]
assert json.load(open(marker))=={'owner':c['vmOwner'],'purpose':'momo-fleet-disposable-preflight'}
os.execve('/usr/local/bin/node',['/usr/local/bin/node',root+'/'+name]+sys.argv[5:],{'PATH':'/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin','LANG':'C'})`;

export const rootRemove = `import os,sys,json,stat,shutil,pwd,re
root=sys.argv[1];assert re.fullmatch('/var/lib/momo-h5-control/[a-f0-9-]{36}',root)
for p in ['/','/var','/var/lib','/var/lib/momo-h5-control',root,'/opt']:
 s=os.lstat(p);assert stat.S_ISDIR(s.st_mode) and s.st_uid==0 and not(s.st_mode&0o022)
rpath=root+'/bootstrap.json';rs=os.lstat(rpath);assert stat.S_ISREG(rs.st_mode) and rs.st_uid==0 and rs.st_nlink==1 and stat.S_IMODE(rs.st_mode)==0o600
r=json.load(open(root+'/bootstrap.json'));assert root==r['root'] and os.lstat(root).st_uid==0 and os.lstat(root).st_ino==r['rootInode']
c=json.load(open(root+'/network-config.json'));assert c['owner']==r['owner'] and json.load(open('/var/lib/momo-fixture-owner.json'))=={'owner':c['vmOwner'],'purpose':'momo-fleet-disposable-preflight'}
network=root+'/network'
if os.path.lexists(network):
 s=json.load(open(network+'/state.json'));assert s['status']=='cleaned' and s['config']['owner']==r['owner'];assert set(os.listdir(network))=={'state.json'}
 os.unlink(network+'/state.json');os.rmdir(network)
guest='/opt/momo-h5-'+r['owner'];g=os.lstat(guest);assert stat.S_ISDIR(g.st_mode) and g.st_ino==r['guestInode'] and g.st_uid==pwd.getpwnam('momofixture').pw_uid;assert shutil.rmtree.avoids_symlink_attacks;shutil.rmtree(guest);assert not os.path.lexists(guest)
for name,row in r['files'].items():
 p=root+'/'+name;s=os.lstat(p);assert stat.S_ISREG(s.st_mode) and s.st_uid==0 and s.st_ino==row['inode'];os.unlink(p)
os.unlink(root+'/bootstrap.json');os.rmdir(root);assert not os.path.lexists(root)
print(json.dumps({'owner':r['owner'],'guestRemoved':True,'rootControlRemoved':True}))`;
