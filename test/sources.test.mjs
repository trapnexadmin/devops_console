import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { TeamError } from '../team/errors.mjs';
import { createTeamHandler } from '../team/http.mjs';
import { createStore, migrate, rekey } from '../team/store.mjs';
import { loadTargetRegistry } from '../team/target-registry.mjs';
import { createVault } from '../team/vault.mjs';

const origin = 'https://team.example';
const workspace = randomUUID();
const target = {id:'sample',workspace,label:'Reporting',environment:'development',provider:'postgresql',
  host:'warehouse.example',port:5432,database:'reports',username:'reader',
  objects:[{schema:'reports',name:'sales',fields:['id','amount']}]};
const password = 'private-fixture-password';
const sampleQuery = {object:'reports.sales',sql:'SELECT id FROM reports.sales'};
const databaseUrl = process.env.OPSDECK_TEST_DATABASE_URL;

test('registry pins a database identity and allowlist to one workspace, without a control-plane fallback',async () => {
  const config = t => JSON.stringify({targets:[t]});
  const registry = await loadTargetRegistry(config(target));
  const old = registry.targets.get(workspace+'/sample');
  assert.equal((await loadTargetRegistry()).targets.size,0);
  assert.equal(registry.targets.get(randomUUID()+'/sample'),undefined);
  for (const change of [{host:'replacement.example'},{objects:[{schema:'reports',name:'sales',fields:['id']}]}]) {
    const next = await loadTargetRegistry(config({...target,...change}));
    assert.notEqual(next.targets.get(workspace+'/sample').digest,old.digest);
  }
  await assert.rejects(loadTargetRegistry(config(target),{host:target.host,port:5432,database:'reports'}),/control-plane/);
  await assert.rejects(loadTargetRegistry(config({...target,connectionString:'ignored'})),/unsupported/);
  await assert.rejects(loadTargetRegistry(config({...target,host:'https://warehouse.example/path'})),/endpoint/);
  await assert.rejects(loadTargetRegistry('{"targets":[],"limits":{"rows":1001}}'),/pilot range/);
  await assert.rejects(loadTargetRegistry(JSON.stringify({targets:[target,target]})),/duplicate/);
});

test('upgrade v1, enroll, grant, inspect and revoke sources through the Team API', {skip:!databaseUrl},async t => {
  const schema = 'bc_'+randomBytes(8).toString('hex');
  const role = schema+'_runtime';
  const root = new pg.Pool({connectionString:databaseUrl});
  const db = new pg.Pool({connectionString:databaseUrl,options:'-c search_path='+schema});
  const runtime = new pg.Pool({connectionString:databaseUrl,options:'-c search_path='+schema+' -c role='+role});
  t.after(async () => {
    await Promise.all([db.end(),runtime.end()]);
    try { await root.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE'); await root.query('DROP ROLE IF EXISTS '+role); }
    finally { await root.end(); }
  });
  await root.query('CREATE SCHEMA '+schema);
  await root.query('CREATE ROLE '+role+' NOLOGIN');
  await root.query('GRANT USAGE ON SCHEMA '+schema+' TO '+role);
  const migration = path => readFile(new URL('../team/migrations/'+path,import.meta.url),'utf8');
  await db.query('CREATE TABLE opsdeck_team_migrations (version integer PRIMARY KEY)');
  await db.query(await migration('001_team.sql'));
  await db.query('INSERT INTO opsdeck_team_migrations VALUES (1)');
  await db.query("INSERT INTO opsdeck_workspaces VALUES ($1,'primary','Original')",[workspace]);
  const firstKey = randomBytes(32).toString('base64');
  const vault = createVault({active:'first',keys:{first:firstKey}});
  const droplet = {id:randomUUID(),workspace_id:workspace,provider:'digitalocean'};
  const ciphertext = vault.seal(droplet,'unchanged-droplet-token');
  await db.query(`INSERT INTO opsdeck_connections
    (id,workspace_id,provider,label,environment,key_version,ciphertext,last_checked_at,resource_count,resources)
    VALUES ($1,$2,'digitalocean','Dev','development',$3,$4,now(),0,'[]')`,[droplet.id,workspace,ciphertext.key_version,ciphertext.ciphertext]);
  const other = randomUUID();
  await db.query("INSERT INTO opsdeck_workspaces VALUES ($1,'other','Other')",[other]);
  const originalViewer = randomUUID();
  await db.query("INSERT INTO opsdeck_users VALUES ($1,'https://identity.example','original',NULL)",[originalViewer]);
  await db.query("INSERT INTO opsdeck_memberships VALUES ($1,$2,'viewer')",[workspace,originalViewer]);
  await db.query('INSERT INTO opsdeck_connection_grants VALUES ($1,$2,$3)',[workspace,droplet.id,originalViewer]);
  await migrate(db,'Do not replace workspace');
  await migrate(db,'Idempotent');
  assert.deepEqual((await db.query('SELECT version FROM opsdeck_team_migrations ORDER BY version')).rows,[{version:1},{version:2},{version:3},{version:4},{version:5},{version:6},{version:7}]);
  await db.query((await migration('staging-runtime-grants.sql')).replaceAll('opsdeck_runtime',role));
  await assert.rejects(runtime.query("UPDATE opsdeck_audit_events SET outcome='success'"),{code:'42501'});
  const store = createStore(runtime);
  assert.ok(await store.ready());
  const inherited = await store.within(originalViewer,workspace,['viewer'],(client,r)=>store.connections(client,workspace,originalViewer,r));
  assert.deepEqual(inherited.map(c=>c.id),[droplet.id]);
  const leases = [randomUUID(),randomUUID(),randomUUID()];
  assert.equal(await store.claimReadSlot(workspace,'sample',leases[0],1000),true);
  assert.equal(await store.claimReadSlot(workspace,'sample',leases[1],1000),true);
  assert.equal(await store.claimReadSlot(workspace,'sample',leases[2],1000),false);
  await db.query('UPDATE opsdeck_read_slots SET expires_at=now() WHERE holder=$1',[leases[1]]);
  assert.ok(await store.claimReadSlot(workspace,'sample',leases[2],1000));
  await Promise.all(leases.map(holder=>store.releaseReadSlot(workspace,'sample',holder)));
  const managed={id:'managed-reporting',workspace,environment:target.environment,label:'Managed reporting',
    provider:'digitalocean',engine:'postgresql',resourceId:randomUUID(),tokenFile:'/run/secrets/fixture-do',
    sourceTarget:target.id};
  const registry = await loadTargetRegistry(JSON.stringify({
    targets:[target,{...target,id:'other-target',workspace:other}],managedDatabases:[managed]
  }));
  let managedCalls=0;
  let managedEndpoint=target.host;
  const calls = [];
  let gate;
  const adapter = async (config,secret,operation,input,{signal}) => {
    assert.equal(config.host,'warehouse.example');
    assert.equal(config.database,'reports');
    calls.push(operation);
    if (secret !== password) throw new TeamError(424,'Database authentication failed.');
    if (operation === 'test') return {};
    if (operation === 'metadata') return {objects:config.objects};
    if (gate) await new Promise(resolve=>{ gate(); signal.addEventListener('abort',resolve,{once:true}); });
    return {columns:['id'],rows:[[3]],hasMore:false,truncated:null};
  };
  const handle = createTeamHandler({origin,store,vault,oidc:{},registry,sourceAdapters:{postgresql:adapter},
    managedDatabaseAdapters:{digitalocean:async ()=>{
      managedCalls++;
      return {status:'online',endpoints:[{host:managedEndpoint,port:target.port}],backups:{state:'available',items:[]}};
    }}});
  const users = {};
  for (const r of ['owner','viewer']) {
    const id=randomUUID(),token=randomBytes(32).toString('base64url');
    await db.query('INSERT INTO opsdeck_users VALUES ($1,$2,$3,$4)',[id,'https://identity.example',r,r+'@example.com']);
    await db.query('INSERT INTO opsdeck_memberships VALUES ($1,$2,$3)',[workspace,id,r]);
    await store.saveSession(createHash('sha256').update(token).digest('hex'),id);
    users[r]={id,cookie:'__Host-opsdeck_session='+token};
  }
  await db.query("INSERT INTO opsdeck_memberships VALUES ($1,$2,'viewer')",[other,users.viewer.id]);
  const base='/team/api/workspaces/'+workspace;
  const path=base+'/sources';
  const call=(url,r='owner',method='GET',body,from=origin,signal) => handle(new Request(origin+url,{method,signal,
    headers:{Cookie:users[r].cookie,Origin:from,'Content-Type':'application/json'},body:body && JSON.stringify(body)}));
  assert.equal((await call(base+'/connections').then(r=>r.json())).connections[0].id,droplet.id);
  const start = await call(path).then(r=>r.json());
  assert.deepEqual(start.targets.map(t=>t.id),['sample']);
  const managedList=base+'/managed-databases', managedDetail=managedList+'/'+managed.id;
  assert.deepEqual((await call(managedList).then(r=>r.json())).databases.map(d=>d.id),[managed.id]);
  assert.deepEqual((await call(managedList+'?environment=production').then(r=>r.json())).databases,[]);
  assert.equal((await call(managedList+'?environment=invalid')).status,400);
  assert.deepEqual((await call(managedList,'viewer').then(r=>r.json())).databases,[]);
  assert.equal((await call(managedDetail,'viewer')).status,404);
  assert.equal(managedCalls,0);
  const entry=registry.managedDatabases.get(workspace+'/'+managed.id);
  entry.readers.push(users.viewer.id);
  assert.equal((await call(managedDetail.replace(workspace,other),'viewer')).status,404);
  assert.equal((await call(managedDetail+'?environment=production','viewer')).status,404);
  assert.equal((await call(managedDetail,'owner','POST',{})).status,405);
  const initialManaged=await call(managedDetail,'viewer').then(r=>r.json());
  assert.equal(initialManaged.database.sourceId,null);
  assert.doesNotMatch(JSON.stringify(initialManaged),/warehouse\.example|endpoints|fixture-do|tokenFile/);
  assert.equal((await call(base+'/search?q=Managed%20reporting','viewer').then(r=>r.json())).hits.length,1);
    const config = {targetId:'sample',password};
  assert.equal((await call(path,'owner','POST',config,'https://elsewhere.example')).status,403);
  assert.equal((await call(path,'viewer','POST',config)).status,403);
  assert.equal((await call(path,'owner','POST',{...config,host:'other.example'})).status,400);
  assert.equal((await call(path,'owner','POST',{...config,targetId:'other-target'})).status,404);
  assert.deepEqual(calls,[]);
  assert.equal((await call(path+'/test','owner','POST',config)).status,200);
  assert.equal((await call(path).then(r=>r.json())).sources.length,0);
  const created=await call(path,'owner','POST',config);
  assert.equal(created.status,201);
  const {id} = await created.json();
  const source=path+'/'+id;
  assert.doesNotMatch(JSON.stringify(await call(path).then(r=>r.json())),/private-fixture|warehouse\.example|ciphertext/);
  assert.equal((await call(path,'viewer').then(r=>r.json())).sources.length,0);
  assert.equal((await call(source+'/query','owner','POST',sampleQuery)).status,403);
  assert.equal((await call(base+'/connections/'+id,'owner','DELETE')).status,404);
  assert.equal((await call(path+'/'+droplet.id,'owner','DELETE')).status,404);
  const access=source+'/access/'+users.viewer.id;
  assert.equal((await call(access,'owner','PUT',{level:'read'})).status,200);
  assert.equal((await call(source+'/metadata','viewer','POST',{})).status,200);
  assert.equal((await call(managedDetail,'viewer').then(r=>r.json())).database.sourceId,id);
  managedEndpoint='different.example';
  assert.equal((await call(managedDetail,'viewer').then(r=>r.json())).database.sourceId,null);
  managedEndpoint=target.host;
  assert.equal((await call(source+'/query','viewer','POST',sampleQuery)).status,403);
  assert.equal((await call(access,'owner','PUT',{level:'query'})).status,200);
  assert.equal((await call(source+'/query','viewer','POST',{...sampleQuery,object:'other.table'})).status,403);
  assert.equal((await call(source.replace(workspace,other)+'/query','viewer','POST',sampleQuery)).status,404);
  assert.equal((await call(source,'owner','PUT',{password:'replacement-denied'})).status,424);
  const result=await call(source+'/query','viewer','POST',sampleQuery).then(r=>r.json());
  assert.deepEqual(result.rows,[[3]]);
  const saved=(await db.query('SELECT * FROM opsdeck_connections WHERE id=$1',[id])).rows[0];
  assert.equal(vault.open(saved),password);
  const entered = new Promise(resolve=>{gate=resolve;});
  const pending=call(source+'/query','viewer','POST',sampleQuery);
  await entered;
  assert.equal((await call(access,'owner','DELETE')).status,200);
  assert.equal((await pending).status,409);
  assert.equal((await call(managedDetail,'viewer').then(r=>r.json())).database.sourceId,null);
  entry.readers.length=0;
  assert.equal((await call(managedDetail,'viewer')).status,404);
  gate=null;
  assert.equal((await call(source+'/query','viewer','POST',sampleQuery)).status,404);
  const events=(await db.query("SELECT action,object_id,details FROM opsdeck_audit_events WHERE action='source.query'")).rows;
  assert.ok(events.some(e=>e.object_id===id && e.details.correlationId===result.correlationId && e.details.fingerprint && e.details.limits.bytes===5242880));
  assert.doesNotMatch(JSON.stringify(events),/SELECT id|fixture-password|warehouse\.example/);
  const newVault = createVault({active:'second',keys:{first:firstKey,second:randomBytes(32).toString('base64')}});
  assert.equal(await rekey(db,newVault),2);
  assert.equal(newVault.open((await db.query('SELECT * FROM opsdeck_connections WHERE id=$1',[id])).rows[0]),password);
  registry.targets.delete(workspace+'/sample');
  assert.equal((await call(path).then(r=>r.json())).sources[0].available,false);
  assert.equal((await call(source,'owner','DELETE')).status,200);
  assert.equal((await call(base+'/connections').then(r=>r.json())).connections[0].id,droplet.id);
});
