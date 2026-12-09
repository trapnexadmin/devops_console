import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { checkEndpoint } from '../team/endpoint-check.mjs';
import { checkDueMonitor } from '../team/monitoring.mjs';
import { loadTargetRegistry } from '../team/target-registry.mjs';
import { createStore, databaseReadiness, migrate } from '../team/store.mjs';
import { createTeamHandler } from '../team/http.mjs';
import { workspaceRoute } from '../public/team-routes.js';
import { incidentPage, monitoringPage } from '../public/team-monitoring.js';
import { captureAwsEvidence, collectAwsEvidence } from '../team/aws-monitoring.mjs';
import { deliverAlert } from '../team/alert-delivery.mjs';

const workspace = randomUUID();
const registration = {id:'app-health',workspace,label:'Application health',environment:'staging',url:'https://status.example.test/healthz'};
const config = (...monitors) => JSON.stringify({targets:[],monitors});
const configured = async input => (await loadTargetRegistry(config(input))).monitors.values().next().value;
const signal = new AbortController().signal;
const blocked = ['127.0.0.1','10.1.2.3','169.254.169.254','100.100.100.200','198.19.0.1','0.0.0.0','::ffff:127.0.0.1','224.0.0.1'];
const aws = {region:'ap-south-1',roleArn:'arn:aws:iam::111122223333:role/OpsDeckRead',instanceId:'i-aaaa1111',
  dbInstanceIdentifier:'staging-db',volumeIds:['vol-aaaa1111'],workloadLog:{group:'/staging/workload',name:'app'},
  releaseLog:{group:'/staging/release',name:'app'}};
const email = {region:'ap-south-1',roleArn:'arn:aws:iam::111122223333:role/OpsDeckMail',from:'alerts@example.test',to:'ops@example.test'};

function awsFixture(now) {
  const ec2 = {send:async ({input})=>{
    if (input.InstanceIds) {
      assert.deepEqual(input.InstanceIds,[aws.instanceId]);
      return {InstanceStatuses:[{InstanceId:aws.instanceId,InstanceState:{Name:'running'},SystemStatus:{Status:'ok'},
        InstanceStatus:{Status:'ok'}},{InstanceId:'i-eeee9999',InstanceState:{Name:'stopped'}}]};
    }
    assert.deepEqual(input.VolumeIds,aws.volumeIds);
    return {Volumes:[{VolumeId:aws.volumeIds[0],Size:24,State:'in-use',VolumeType:'gp3'},
      {VolumeId:'vol-eeee9999',Size:999,State:'available'}]};
  }};
  const rds = {send:async ({input})=>{
    assert.equal(input.DBInstanceIdentifier,aws.dbInstanceIdentifier);
    return {DBInstances:[{DBInstanceIdentifier:aws.dbInstanceIdentifier,DBInstanceStatus:'available',Engine:'postgres'}]};
  }};
  const metrics = {send:async ({input})=>{
    assert.ok(input.MetricDataQueries.length<=10);
    return {MetricDataResults:[{Id:'m0',StatusCode:'Complete',Timestamps:[new Date(now-60000),new Date(now+60000)],Values:[12,99]}]};
  }};
  const logs = {send:async ({input})=>{
    assert.equal(input.unmask,false);
    assert.equal(input.limit,25);
    assert.equal(input.endTime,now);
    const message = input.logGroupName===aws.releaseLog.group ?
      {event:'opsdeck.release.verified',health:'healthy',sha:'a'.repeat(40),digest:'sha256:'+'b'.repeat(64)} :
      {event:'opsdeck.workload',health:'unhealthy',restarts:3};
    return {events:[{timestamp:now-10,message:JSON.stringify({...message,token:'sensitive-extra'})},
      {timestamp:now-20,message:'arbitrary log line token=sensitive-extra'}]};
  }};
  return {ec2,rds,metrics,logs};
}

test('AWS evidence is scoped to registered IDs and retains only structured log fields',async()=>{
  const now = Date.now();
  const fixture = awsFixture(now);
  const data = await collectAwsEvidence(aws,fixture,signal,now);
  assert.equal(data.compute.value.state,'running');
  assert.equal(data.database.value.status,'available');
  assert.equal(data.storage.value.length,1);
  assert.equal(data.metrics.value[0].value,12);
  assert.equal(data.workload.value.restarts,3);
  assert.equal(data.release.value.sha,'a'.repeat(40));
  assert.doesNotMatch(JSON.stringify(data),/sensitive-extra|eeee9999/);
  fixture.metrics.send = async () => { throw Object.assign(new Error('private provider message'),{name:'ThrottlingException'}); };
  assert.deepEqual((await collectAwsEvidence(aws,fixture,signal,now)).metrics,{state:'throttled'});
  await assert.rejects(configured({...registration,aws:{...aws,region:'https://example.test'}}),/AWS monitoring/);
  await assert.rejects(configured({...registration,email:{...email,to:'ops@example.test,bad@example.test'}}),/SES route/);
});

test('monitor registrations pin identity and scheme and reject alternate destinations or input fields',async () => {
  const target = await configured(registration);
  assert.equal(target.hostname,'status.example.test');
  assert.equal(target.path,'/healthz');
  assert.equal(target.failureThreshold,2);
  for (const url of ['http://status.example.test','https://0x7f000001','https://[::1]','https://status.example.test:8080',
    'https://user:pass@status.example.test','https://status.example.test/?secret=1','https://status.example.test/#section']) {
    await assert.rejects(configured({...registration,url}),/HTTPS hostname/);
  }
  await assert.rejects(configured({...registration,headers:{Authorization:'secret'}}),/unexpected monitor fields/);
  await assert.rejects(configured({...registration,intervalSeconds:2}),/timing/);
  await assert.rejects(loadTargetRegistry(config(registration,registration)),/duplicate/);
  const moved = await configured({...registration,url:'https://status.example.test/ready'});
  assert.notEqual(moved.digest,target.digest);
});

test('a probe fails closed for any restricted DNS answer before opening a socket',async () => {
  const target = await configured(registration);
  for (const ip of blocked) {
    const check = await checkEndpoint(target,signal,{
      resolve:async () => ['93.184.215.14',ip],request:() => assert.fail('unexpected connection')
    });
    assert.equal(check.result,'destination');
    assert.equal(check.httpStatus,null);
  }
});

test('probes pin the checked address, verify TLS and never follow redirects or consume response bodies',async () => {
  const target = await configured(registration);
  let requests = 0;
  let closed = false;
  const check = await checkEndpoint(target,signal,{
    resolve:async host => {
      assert.equal(host,target.hostname);
      return ['93.184.215.14'];
    },
    request:(options,respond) => {
      requests++;
      assert.equal(options.hostname,target.hostname);
      assert.equal(options.servername,target.hostname);
      assert.equal(options.rejectUnauthorized,true);
      assert.equal(options.path,'/healthz');
      assert.equal(options.port,443);
      assert.ok(options.maxHeaderSize <= 8192);
      options.lookup('rebound.example.test',{},(error,address,family)=>{
        assert.equal(error,null);
        assert.equal(address,'93.184.215.14');
        assert.equal(family,4);
      });
      const request = new EventEmitter();
      request.end = () => respond(Object.assign(new EventEmitter(),{
        statusCode:302,headers:{location:'https://127.0.0.1/'},destroy:()=>{closed=true;}
      }));
      return request;
    }
  });
  assert.equal(requests,1);
  assert.ok(closed);
  assert.equal(check.result,'http');
  assert.equal(check.httpStatus,302);
});

test('probe timeouts and TLS failures return only bounded diagnostics, and shutdown cancels collection',async () => {
  const target = await configured(registration);
  const resolve = async () => ['93.184.215.14'];
  const tlsFailure = await checkEndpoint(target,signal,{
    resolve,request:() => {
      const request = new EventEmitter();
      request.end = () => request.emit('error',Object.assign(new Error('provider detail'),{code:'ERR_TLS_CERT_ALTNAME_INVALID'}));
      return request;
    }
  });
  assert.deepEqual(tlsFailure,{result:'tls',httpStatus:null,latencyMs:tlsFailure.latencyMs});
  const timedOut = await checkEndpoint({...target,timeoutMs:20},signal,{
    resolve,request:options => {
      const request = new EventEmitter();
      request.end = () => {
        const keepAlive = setTimeout(()=>{},200);
        options.signal.addEventListener('abort',()=>{
          clearTimeout(keepAlive);
          request.emit('error',options.signal.reason);
        },{once:true});
      };
      return request;
    }
  });
  assert.equal(timedOut.result,'timeout');
  assert.equal(await checkEndpoint(target,AbortSignal.abort(),{resolve}),null);
});

test('incident links preserve workspace scope and the UI exposes real evidence and responder controls',() => {
  const id = randomUUID();
  const observedAt = new Date().toISOString();
  const latest = {result:'http',httpStatus:502,latencyMs:221,observedAt};
  const incident = {id,label:'Orders <API>',environment:'staging',severity:'warning',firstFailedAt:observedAt,
    openedAt:observedAt,lastFailure:latest};
  assert.deepEqual(workspaceRoute('#/alerts/'+workspace+'/'+id),{page:'alerts',workspaceId:workspace,incidentId:id});
  assert.equal(workspaceRoute('#/alerts/'+workspace+'/unexpected').page,'overview');
  assert.match(monitoringPage({monitors:[{...incident,latest,stale:true}]}),/Stale/);
  assert.match(incidentPage({incident,checks:[latest]},'operator'),/HTTP 502/);
  assert.match(incidentPage({incident,checks:[latest]},'operator'),/acknowledge-incident/);
  assert.doesNotMatch(incidentPage({incident,checks:[latest]},'viewer'),/acknowledge-incident|Orders <API>/);
});

const databaseUrl = process.env.OPSDECK_TEST_DATABASE_URL;
test('PostgreSQL persists one incident, scopes its API and discards collectors that lost their lease',{skip:!databaseUrl,timeout:20000},async t => {
  const schema = 'monitor_'+randomBytes(8).toString('hex');
  const role = schema+'_runtime';
  const root = new pg.Pool({connectionString:databaseUrl});
  const db = new pg.Pool({connectionString:databaseUrl,options:'-c search_path='+schema});
  const runtime = new pg.Pool({connectionString:databaseUrl,options:'-c search_path='+schema+' -c role='+role});
  t.after(async () => {
    await Promise.all([db.end(),runtime.end()]);
    try {
      await root.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
      await root.query('DROP ROLE IF EXISTS '+role);
    } finally { await root.end(); }
  });
  await root.query('CREATE SCHEMA '+schema);
  await root.query('CREATE ROLE '+role+' NOLOGIN');
  await root.query('GRANT USAGE ON SCHEMA '+schema+' TO '+role);
  assert.deepEqual((await databaseReadiness(runtime)).missingRelations,['opsdeck_team_migrations']);
  await migrate(db,'Monitoring test');
  assert.deepEqual((await databaseReadiness(runtime)).missingPrivileges,['SELECT ON opsdeck_team_migrations']);
  const grants = await readFile(new URL('../team/migrations/staging-runtime-grants.sql',import.meta.url),'utf8');
  await db.query(grants.replaceAll('opsdeck_runtime',role));
  const store = createStore(runtime);
  assert.ok(await store.ready());
  assert.deepEqual(await databaseReadiness(runtime),{
    ready:true,appliedMigrations:[1,2,3,4,5,6,7],missingMigrations:[],missingRelations:[],missingPrivileges:[]
  });
  await db.query('DELETE FROM opsdeck_team_migrations WHERE version=3');
  assert.deepEqual((await databaseReadiness(runtime)).missingMigrations,[3]);
  assert.equal(await store.ready(),false);
  await db.query('INSERT INTO opsdeck_team_migrations VALUES (3)');
  await db.query('ALTER TABLE opsdeck_monitor_evidence RENAME TO temporarily_missing');
  assert.deepEqual((await databaseReadiness(runtime)).missingRelations,['opsdeck_monitor_evidence']);
  await db.query('ALTER TABLE temporarily_missing RENAME TO opsdeck_monitor_evidence');
  await db.query('REVOKE DELETE ON opsdeck_read_slots FROM '+role);
  await db.query('REVOKE INSERT ON opsdeck_monitor_samples FROM '+role);
  assert.deepEqual((await databaseReadiness(runtime)).missingPrivileges,[
    'INSERT ON opsdeck_monitor_samples','DELETE ON opsdeck_read_slots'
  ]);
  assert.equal(await store.ready(),false);
  await db.query('GRANT DELETE ON opsdeck_read_slots TO '+role);
  await db.query('GRANT INSERT ON opsdeck_monitor_samples TO '+role);
  const other = randomUUID();
  await db.query("INSERT INTO opsdeck_workspaces VALUES ($1,'monitoring','Monitoring'),($2,'other','Other')",[workspace,other]);
  const registry = await loadTargetRegistry(config({...registration,aws,email}));
  const target = registry.monitors.get(workspace+'/'+registration.id);
  async function user(workspaceRole) {
    const id = randomUUID();
    const token = randomBytes(32).toString('base64url');
    await db.query("INSERT INTO opsdeck_users (id,issuer,subject) VALUES ($1,'https://identity.example',$2)",[id,id]);
    await db.query('INSERT INTO opsdeck_memberships VALUES ($1,$2,$3),($4,$2,$3)',[workspace,id,workspaceRole,other]);
    await store.saveSession(createHash('sha256').update(token).digest('hex'),id);
    return 'opsdeck_session='+token;
  }
  const origin = 'http://localhost:8000';
  const handle = createTeamHandler({origin,secure:false,store,registry});
  const operator = await user('operator');
  const viewer = await user('viewer');
  const owner = await user('owner');
  const read = (tenant,path,cookie = viewer,method = 'GET',values) =>
    handle(new Request(origin+'/team/api/workspaces/'+tenant+path,{method,headers:{Cookie:cookie,Origin:origin,
      ...(values?{'Content-Type':'application/json'}:{})},body:values?JSON.stringify(values):undefined}));
  const body = async (tenant,path,cookie) => {
    const response = await read(tenant,path,cookie);
    assert.equal(response.status,200,response.ok?undefined:await response.text());
    return response.json();
  };
  const failure = async () => ({result:'http',httpStatus:502,latencyMs:18});
  const recovery = async () => ({result:'ok',httpStatus:200,latencyMs:12});
  const due = () => db.query('UPDATE opsdeck_monitor_leases SET next_check_at=now() WHERE workspace_id=$1',[workspace]);
  const rule = {failureThreshold:2,recoveryThreshold:1,severity:'warning',failureSeconds:0,cooldownSeconds:0,
    silenceUntil:null,noData:'alert',emailEnabled:true};
  const ruleUrl = '/monitoring/rules/'+target.id+'?environment=staging';
  assert.equal((await read(workspace,ruleUrl,viewer,'PUT',rule)).status,403);
  assert.equal((await read(workspace,ruleUrl,owner,'PUT',{...rule,silenceUntil:'2024-04-31T00:00:00.000Z'})).status,400);
  assert.equal((await read(workspace,ruleUrl,owner,'PUT',rule)).status,200);
  assert.equal((await body(workspace,'/monitoring?environment=production')).monitors.length,0);
  assert.equal(await checkDueMonitor(runtime,target,signal,failure),true);
  assert.equal((await body(workspace,'/alerts')).incidents.length,0);
  await due();
  let release;
  const entered = Promise.withResolvers();
  const slow = checkDueMonitor(runtime,target,signal,() => {
    entered.resolve();
    return new Promise(resolve=>{release=resolve;});
  });
  await Promise.race([entered.promise,slow]);
  assert.equal(await checkDueMonitor(runtime,target,signal,failure),false);
  release(await failure());
  assert.equal(await slow,true);
  await due();
  assert.equal(await checkDueMonitor(runtime,target,signal,failure),true);
  const {incidents} = await body(workspace,'/alerts');
  assert.equal(incidents.length,1);
  const incident = incidents[0];
  assert.equal(incident.lastFailure.httpStatus,502);
  assert.equal((await body(workspace,'/monitoring')).activeIncidents,1);
  assert.ok(!JSON.stringify(await body(workspace,'/monitoring')).includes(target.hostname));
  const path = '/alerts/'+incident.id;
  assert.equal((await read(other,path)).status,404);
  assert.equal((await read(workspace,path+'?environment=production')).status,404);
  assert.equal((await read(workspace,path+'/acknowledge',viewer,'POST')).status,403);
  assert.equal((await read(workspace,path+'/acknowledge',operator,'POST')).status,200);
  assert.equal((await read(workspace,path+'/acknowledge',operator,'POST')).status,200);
  assert.ok((await body(workspace,path)).incident.acknowledgedAt);
  assert.equal((await db.query("SELECT 1 FROM opsdeck_audit_events WHERE action='incident.acknowledged'")).rowCount,1);
  assert.equal((await read(workspace,path+'/assigned',operator,'POST')).status,200);
  assert.ok((await body(workspace,path,operator)).assignee.isYou);
  assert.equal((await read(workspace,path+'/noted',viewer,'POST',{note:'Forbidden'})).status,403);
  assert.equal((await read(workspace,path+'/noted',operator,'POST',{note:'Checking the staging upstream'})).status,200);
  assert.equal((await body(workspace,path)).events[0].note,'Checking the staging upstream');
  assert.equal((await read(workspace,path+'/resolved',operator,'POST')).status,409);
  assert.equal(await captureAwsEvidence(runtime,target,(abort,now)=>collectAwsEvidence(aws,awsFixture(now),abort,now),signal),true);
  assert.equal((await body(workspace,path)).aws[0].compute.value.state,'running');
  assert.equal(Object.hasOwn((await body(workspace,path)).aws[0],'logs'),false);
  assert.equal((await body(workspace,path,owner)).aws[0].logs.value[0].restarts,3);
  assert.equal((await body(other,'/monitoring')).monitors.length,0);
  assert.equal((await db.query('SELECT 1 FROM opsdeck_alert_deliveries')).rowCount,1);
  assert.equal(await deliverAlert(runtime,target,async ()=>{throw {$metadata:{httpStatusCode:429}};},signal),true);
  assert.equal((await body(workspace,path)).deliveries[0].status,'queued');
  await db.query('UPDATE opsdeck_alert_deliveries SET due_at=now()');
  assert.equal(await deliverAlert(runtime,target,async command=>{
    assert.deepEqual(command.input.Destination.ToAddresses,[email.to]);
    return {MessageId:'fixture-opened'};
  },signal),true);
  assert.equal(await deliverAlert(runtime,target,async()=>assert.fail('duplicate email'),signal),false);
  await due();
  const delayed = Promise.withResolvers();
  const collecting = Promise.withResolvers();
  const expired = checkDueMonitor(runtime,target,signal,() => {
    collecting.resolve();
    return delayed.promise;
  });
  await Promise.race([collecting.promise,expired]);
  await db.query('UPDATE opsdeck_monitor_leases SET lease_until=now() WHERE workspace_id=$1',[workspace]);
  assert.equal(await checkDueMonitor(runtime,target,signal,recovery),true);
  delayed.resolve(await failure());
  assert.equal(await expired,false);
  const resolved = await body(workspace,path);
  assert.ok(resolved.incident.recoveredAt);
  assert.equal(resolved.checks[0].httpStatus,200);
  assert.equal((await body(workspace,'/monitoring')).activeIncidents,0);
  assert.equal(await deliverAlert(runtime,target,async()=>{throw new Error('ambiguous connection error');},signal),true);
  assert.equal((await body(workspace,path)).deliveries.at(-1).status,'unknown');
  assert.equal(await deliverAlert(runtime,target,async()=>assert.fail('ambiguous delivery was replayed'),signal),false);
  assert.equal((await read(workspace,path+'/resolved',operator,'POST')).status,200);
  assert.ok((await body(workspace,path)).incident.resolvedAt);
  // A silence preserves the next incident while suppressing email.
  assert.equal((await read(workspace,ruleUrl,owner,'PUT',{...rule,failureThreshold:1,
    silenceUntil:new Date(Date.now()+60000).toISOString()})).status,200);
  await due();
  assert.equal(await checkDueMonitor(runtime,target,signal,failure),true);
  const later = (await body(workspace,'/alerts')).incidents.find(item=>!item.recoveredAt);
  assert.ok(later);
  assert.equal((await body(workspace,'/alerts/'+later.id)).deliveries.length,0);
});
