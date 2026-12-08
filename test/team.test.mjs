import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { createTeamHandler } from '../team/http.mjs';
import { canOpen, workspaceOverview } from '../public/team-console.js';
import { consoleHash, workspaceRoute } from '../public/team-routes.js';
import { inventoryOverview } from '../public/team-inventory.js';
import { createStore, migrate, rekey } from '../team/store.mjs';
import { createVault } from '../team/vault.mjs';
import { TeamError } from '../team/errors.mjs';
import { executeApproved } from '../team/operation-executor.mjs';
import { InventoryError } from '../server/digitalocean.mjs';

const origin = 'https://opsdeck.example';
const issuer = 'https://identity.example';
const databaseUrl = process.env.OPSDECK_TEST_DATABASE_URL;
const providerToken = 'dop_v1_fictional-staging-token';
const nextToken = 'dop_v1_fictional-second-token';
const key1 = randomBytes(32).toString('base64');
const initialVault = createVault({ active:'first',keys:{ first:key1 } });

test('team startup reports failed checks without exposing configuration values', async t => {
  const entry = fileURLToPath(new URL('../team/start.mjs',import.meta.url));
  const database = 'postgresql://opsdeck:private-db-password@127.0.0.1:1/opsdeck';
  const secretFile = 'absent-private-oidc-secret-' + randomUUID();
  const invalidKeyring = 'private-invalid-json-keyring';
  const configured = {
    OPSDECK_ORIGIN:origin, OPSDECK_DATABASE_URL:database, OPSDECK_OIDC_ISSUER:issuer, OPSDECK_OIDC_CLIENT_ID:'opsdeck'
  };
  for (const [name, env, message] of [
    ['missing database URL', { OPSDECK_ORIGIN:origin }, 'Missing OPSDECK_DATABASE_URL.'],
    ['missing OIDC secret', configured, 'Missing OPSDECK_OIDC_CLIENT_SECRET.'],
    ['unreadable OIDC secret file', { ...configured,OPSDECK_OIDC_CLIENT_SECRET_FILE:secretFile }, 'Cannot read OPSDECK_OIDC_CLIENT_SECRET_FILE.'],
    ['invalid keyring', { ...configured,OPSDECK_OIDC_CLIENT_SECRET:'private-oidc-secret',OPSDECK_ENCRYPTION_KEYS:invalidKeyring },
      'Invalid OPSDECK_ENCRYPTION_KEYS. Check the keyring JSON and active key.']
  ]) {
    await t.test(name, () => {
      const { error,status,stderr } = spawnSync(process.execPath,[entry],{ env,encoding:'utf8',timeout:5000 });
      assert.ifError(error);
      assert.equal(status,1);
      assert.equal(stderr.trim(),'OpsDeck startup failed. ' + message);
    });
  }
});

test('versioned vault rejects ciphertext moved to another tenant or connection', () => {
  const context = { workspace_id:randomUUID(), id:randomUUID(), provider:'digitalocean' };
  const row = { ...context, ...initialVault.seal(context,providerToken) };
  assert.notEqual(row.ciphertext,providerToken);
  assert.equal(initialVault.open(row),providerToken);
  assert.throws(() => initialVault.open({ ...row,workspace_id:randomUUID() }));
  assert.throws(() => initialVault.open({ ...row,id:randomUUID() }));
  assert.throws(() => initialVault.open({ ...row,key_version:'unavailable' }));
});

test('overview keeps overlapping snapshots separate and labels partial or failed reads', () => {
  const sample = { id:'first',label:'<Dev>',environment:'development',count:1002,
    checkedAt:'2026-03-01T10:00:00Z',accessError:'Provider check unavailable',
    resources:[{id:7,name:'sample',region:'blr1',state:'Running',size:'small'}] };
  const html = inventoryOverview([sample,{ ...sample,id:'second',label:'Other' }],'viewer');
  assert.equal(html.split('<h3>development</h3>').length - 1,1);
  assert.equal(html.split('1 of 1002 rows shown · Partial inventory').length - 1,2);
  assert.match(html,/&lt;Dev&gt;/);
  assert.match(html,/Last successful check <time datetime="2026-03-01T10:00:00Z"/);
  assert.match(html,/Provider check failed: Provider check unavailable/);
  assert.doesNotMatch(html,/2004|data-act="(?:refresh|access|rotate|remove)"/);
});

test('overview distinguishes scope from a successfully checked empty provider', () => {
  assert.match(inventoryOverview([],'owner'),/No infrastructure connections configured/);
  assert.match(inventoryOverview([],'viewer'),/No connections shared with you/);
  assert.match(inventoryOverview([],'auditor'),/role does not include inventory access/);
  const html = inventoryOverview([{ id:'empty',label:'Empty',environment:'production',count:0,
    resources:[],checkedAt:'2026-03-01T10:00:00Z' }],'operator');
  assert.match(html,/provider returned no Droplets/);
  assert.match(html,/data-act="refresh"/);
  assert.doesNotMatch(html,/data-act="access"|No connections shared/);
});

test('live dashboard counts readable sources and keeps unavailable integrations explicit', () => {
  const connections = [{ label:'Staging <account>',environment:'staging',count:32,resources:[{}],
    checkedAt:'2026-03-01T10:00:00Z',accessError:'Provider check unavailable' }];
  const html = workspaceOverview({role:'owner',connections,sources:[
    {provider:'postgresql',available:true,canRead:true},
    {provider:'mongodb',available:true,canRead:false},
    {provider:'github',available:true,canRead:false}
  ]});
  assert.match(html,/Staging &lt;account&gt;/);
  assert.match(html,/Provider check unavailable/);
  assert.match(html,/#\/databases[^]*?<strong>1<\/strong><div class="metric-hint">Readable database sources/);
  assert.match(html,/#\/deployments[^]*?<strong>—<\/strong><div class="metric-hint">Read grant required/);
  assert.match(html,/Monitoring is not connected/);
  const missing = workspaceOverview({role:'viewer',connections:[],sources:undefined});
  assert.match(missing,/No connections shared/);
  assert.match(missing,/Source list unavailable/);
  assert.doesNotMatch(missing,/Staging|Snapshot available/);
});

test('live console resolves its own pages and legacy source links without granting page access', () => {
  const workspaceId = randomUUID(), sourceId = randomUUID();
  assert.deepEqual(workspaceRoute(''),{page:'overview'});
  assert.deepEqual(workspaceRoute('#/deployments'),{page:'deployments'});
  assert.deepEqual(workspaceRoute('#/sources/'+workspaceId+'/'+sourceId),{workspaceId,sourceId});
  assert.deepEqual(workspaceRoute('#/infrastructure/'+sourceId),{page:'infrastructure',connectionId:sourceId});
  for (const hash of ['#/constructor','#/sources/workspace-id','#/databases/foreign','//other.example','#//other.example']) {
    assert.equal(consoleHash(hash),'');
    assert.deepEqual(workspaceRoute(hash),{page:'overview'});
  }
  assert.equal(canOpen('databases','viewer'),true);
  assert.equal(canOpen('settings','viewer'),false);
  assert.equal(canOpen('audit','auditor'),true);
  assert.equal(canOpen('databases','auditor'),false);
});

test('demo aliases the live shell and the optional preview loads the fixture app', async () => {
  const handler = createTeamHandler({origin,store:{},oidc:{},vault:initialVault});
  const call = path => handler(new Request(origin+path));
  for (const path of ['/demo','/demo/']) {
    const response = await call(path);
    assert.equal(response.status,303);
    assert.equal(response.headers.get('location'),'/');
    assert.equal(response.headers.get('cache-control'),'no-store');
  }
  assert.match(await (await call('/')).text(),/src="\/team\.js"/);
  assert.match(await (await call('/preview')).text(),/src="\.\/app\.js"/);
  assert.match(await (await call('/sw.js')).text(),/OpsDeck is offline/);
});

test('team HTTP flows enforce membership and resource access against PostgreSQL', { skip:!databaseUrl }, async t => {
  const schema = 'opsdeck_test_' + randomBytes(8).toString('hex');
  const root = new pg.Pool({ connectionString:databaseUrl });
  await root.query('CREATE SCHEMA ' + schema);
  const role = schema + '_runtime';
  const db = new pg.Pool({ connectionString:databaseUrl, options:'-c search_path=' + schema });
  const runtime = new pg.Pool({ connectionString:databaseUrl, options:'-c search_path=' + schema + ' -c role=' + role });
  t.after(async () => {
    await Promise.all([runtime.end(),db.end()]);
    try {
      await root.query('DROP SCHEMA ' + schema + ' CASCADE');
      await root.query('DROP ROLE IF EXISTS ' + role);
    } finally { await root.end(); }
  });
  await migrate(db,'OpsDeck Test');
  await migrate(db,'Duplicate name must not replace the original');
  await root.query('CREATE ROLE ' + role + ' NOLOGIN');
  await root.query('GRANT USAGE ON SCHEMA ' + schema + ' TO ' + role);
  const grants = await readFile(new URL('../team/migrations/staging-runtime-grants.sql',import.meta.url),'utf8');
  await db.query(grants.replaceAll('opsdeck_runtime',role));
  for (const sql of [
    'UPDATE opsdeck_audit_events SET action = action',
    'DELETE FROM opsdeck_audit_events',
    'CREATE TABLE unauthorized (id integer)'
  ]) {
    await assert.rejects(runtime.query(sql),error => error.code === '42501');
  }

  let discovered = 0;
  let pauseInventory;
  const oidc = {
    start:async () => ({
      state:'opaque-state',verifier:'saved-pkce',nonce:'saved-nonce',location:issuer+'/authorize'
    }),
    complete:async (url,check) => {
      assert.equal(check.verifier,'saved-pkce');
      assert.equal(check.nonce,'saved-nonce');
      if (url.searchParams.get('state') !== check.state) throw new Error('bad state');
      const subject = url.searchParams.get('code');
      return { subject,issuer,email:subject === 'unverified' ? null : subject + '@example.com' };
    }
  };
  const awsInventory = new Map(), operationGrants=[];
  let awsDenied = false;
  const handle = createTeamHandler({
    registry:{awsInventory,operationGrants,targets:new Map()},
    listEc2:async entry=>{
      if (awsDenied) throw new TeamError(424,'AWS rejected the inventory role.');
      return ['allowed','hidden'].map((name,i)=>({id:'i-'+i,name:entry.id+'-'+name,
        region:entry.region,account:entry.roleArn.split(':')[4],state:'running',size:'t3.micro'}));
    },
    origin,bootstrapSubject:'owner',store:createStore(runtime),vault:initialVault,oidc,
    listDroplets:async (token) => {
      discovered++;
      if (pauseInventory) await pauseInventory();
      if (![providerToken,nextToken].includes(token)) throw new InventoryError('fixture must not return',424,'credentials');
      return [{ id:12,name:'staging-droplet',region:'blr1',state:'Running',size:'s-small',rootSecret:'never-return' },
        {id:13,name:'private-droplet',region:'blr1',state:'Running',size:'s-small'}];
    },
    onError:() => { throw new Error('unexpected server error'); }
  });
  async function call(path, { method = 'GET', cookie, body, source = origin, headers = {} } = {}) {
    return handle(new Request(origin + path,{ method, headers:{
      ...(cookie ? { Cookie:cookie } : {}), ...(method === 'GET' ? {} : { Origin:source }),
      ...(body ? { 'Content-Type':'application/json' } : {}), ...headers
    }, body:body ? JSON.stringify(body) : undefined }));
  }
  const cookieOf = (response,name) => response.headers.getSetCookie().find(value => value.startsWith(name+'='))?.split(';')[0];
  async function login(name,returnTo) {
    const begin = await call('/auth/login',{ method:'POST',body:returnTo?{returnTo}:undefined });
    assert.equal(begin.status,200);
    assert.deepEqual(await begin.json(),{location:issuer+'/authorize'});
    const browser = cookieOf(begin,'__Host-opsdeck_login');
    const redirect = '/auth/callback?state=opaque-state&code=' + name;
    const target = cookieOf(begin,'__Host-opsdeck_return');
    const done = await call(redirect,{ cookie:[browser,target].filter(Boolean).join('; ') });
    assert.equal(done.status,303);
    const repeat = await call(redirect,{ cookie:browser });
    assert.equal(repeat.headers.get('location'),'/?signIn=expired');
    return { cookie:cookieOf(done,'__Host-opsdeck_session'), location:done.headers.get('location') };
  }

  assert.deepEqual(await (await call('/healthz')).json(),{status:'ready'});
  assert.equal((await call('/team/api/me',{ headers:{'oai-authenticated-user-id':'owner'} })).status,401);
  assert.equal((await call('/auth/login',{method:'POST',source:'https://other.example'})).status,403);
  assert.equal((await login('stranger')).location,'/?signIn=invite');
  const signedIn = await login('owner','#/deployments');
  assert.equal(signedIn.location,'/#/deployments');
  const owner = signedIn.cookie;
  assert.ok(owner);
  const ownerInfo = await (await call('/team/api/me',{cookie:owner})).json();
  const workspace = ownerInfo.workspaces[0];
  assert.equal(workspace.role,'owner');
  assert.equal(workspace.name,'OpsDeck Test');
  const lastActivity = (await db.query(`UPDATE opsdeck_sessions SET last_seen_at = now() - interval '5 minutes'
    WHERE user_id=$1 RETURNING last_seen_at`,[ownerInfo.user.id])).rows[0].last_seen_at;
  const refreshHeader = {'X-OpsDeck-Refresh':'1'};
  assert.equal((await call('/team/api/me',{cookie:owner,headers:refreshHeader})).status,200);
  const lastSeen = async () => (await db.query('SELECT last_seen_at FROM opsdeck_sessions WHERE user_id=$1',[ownerInfo.user.id])).rows[0].last_seen_at;
  assert.deepEqual(await lastSeen(),lastActivity);
  assert.equal((await call('/team/api/me',{cookie:owner})).status,200);
  assert.ok(await lastSeen() > lastActivity);
  const dashboard = await call('/',{cookie:owner});
  assert.equal(dashboard.status,200);
  assert.equal(dashboard.headers.get('cache-control'),'no-store');
  const dashboardHtml = await dashboard.text();
  assert.match(dashboardHtml,/id="team-sidebar"/);
  assert.match(dashboardHtml,/src="\/team\.js"/);
  assert.equal((await call('/team-console.js')).status,200);
  const rootPath = '/team/api/workspaces/' + workspace.id;

  for (const [name,role] of [['viewer','viewer'],['operator','operator'],['unverified','admin']]) {
    assert.equal((await call(rootPath+'/invitations',{method:'PUT',cookie:owner,body:{email:name+'@example.com',role}})).status,200);
  }
  assert.equal((await login('unverified')).location,'/?signIn=invite');
  const viewerLogin = await login('viewer','https://other.example');
  assert.equal(viewerLogin.location,'/');
  const viewer = viewerLogin.cookie;
  const operator = (await login('operator')).cookie;
  const viewerId = (await (await call('/team/api/me',{cookie:viewer})).json()).user.id;
  const operatorId = (await (await call('/team/api/me',{cookie:operator})).json()).user.id;
  const body = {label:'Sandbox',environment:'staging',token:providerToken};
  assert.equal((await call(rootPath+'/connections',{method:'POST',cookie:viewer,body})).status,403);
  assert.equal((await call(rootPath+'/connections',{method:'POST',cookie:owner,body,source:'https://other.example'})).status,403);
  assert.equal(discovered,0);

  const created = await call(rootPath+'/connections',{method:'POST',cookie:owner,body});
  assert.equal(created.status,201);
  assert.equal(created.headers.get('cache-control'),'no-store');
  const info = (await created.json()).connection;
  const path = rootPath+'/connections/'+info.id;
  assert.equal(info.resources[0].name,'staging-droplet');
  assert.doesNotMatch(JSON.stringify(info),/never-return|fictional-staging|ciphertext/);
  const before = (await db.query('SELECT * FROM opsdeck_connections WHERE id=$1',[info.id])).rows[0];
  assert.equal(initialVault.open(before),providerToken);
  assert.doesNotMatch(JSON.stringify(before),/fictional-staging/);

  assert.deepEqual((await (await call(rootPath+'/connections',{cookie:viewer})).json()).connections,[]);
  const search = rootPath+'/search?q=staging-droplet';
  assert.deepEqual(await (await call(search,{cookie:viewer})).json(),{hits:[]});
  assert.equal((await call(path+'/access/'+viewerId,{method:'PUT',cookie:owner})).status,200);
  assert.equal((await call(path+'/access/'+operatorId,{method:'PUT',cookie:owner})).status,200);
  assert.equal((await (await call(rootPath+'/connections',{cookie:viewer})).json()).connections[0].id,info.id);
  const match = await (await call(search+'&environment=staging',{cookie:viewer})).json();
  assert.deepEqual(match.hits,[{label:'staging-droplet',detail:'Droplet 12 · staging · Sandbox',href:'#/infrastructure/'+info.id}]);
  assert.deepEqual(await (await call(search+'&environment=production',{cookie:viewer})).json(),{hits:[]});
  assert.equal((await call(search+'&environment=unsupported',{cookie:viewer})).status,400);
  assert.equal((await call(path+'/refresh',{method:'POST',cookie:viewer})).status,403);
  assert.equal((await call(path+'/refresh',{method:'POST',cookie:operator})).status,200);
  assert.equal((await call(path+'/refresh',{method:'POST',cookie:owner})).status,200);

  await call(rootPath+'/invitations',{method:'PUT',cookie:owner,body:{email:'reviewer@example.com',role:'approver'}});
  const reviewer=(await login('reviewer')).cookie;
  const opPath=rootPath+'/operations';
  const opBody={connection:info.id,server:'12',action:'start'};
  const requestOp=()=>call(opPath,{method:'POST',cookie:operator,body:opBody});
  assert.equal((await requestOp()).status,403);
  operationGrants.push({workspace:workspace.id,operator:operatorId,connection:info.id,server:'12',actions:['start']});
  assert.equal((await call(opPath,{cookie:viewer})).status,403);
  const requested=await requestOp();
  assert.equal(requested.status,201);
  let {id:opId}=await requested.json();
  const approve=cookie=>call(opPath+'/'+opId+'/approved',{method:'POST',cookie});
  assert.equal((await approve(operator)).status,403);
  assert.equal((await approve(reviewer)).status,200);
  assert.equal((await approve(reviewer)).status,409);
  const binding={workspace:workspace.id,connection:info.id,provider:'digitalocean'};
  let writes=0;
  const dispatch=()=>executeApproved(runtime,opId,operationGrants,binding,async()=>{writes++;return 'fixture-receipt';});
  await call(path+'/access/'+operatorId,{method:'DELETE',cookie:owner});
  await assert.rejects(dispatch());
  assert.equal(writes,0);
  await call(path+'/access/'+operatorId,{method:'PUT',cookie:owner});
  await assert.rejects(dispatch());
  opId=(await (await requestOp()).json()).id;
  assert.equal((await approve(reviewer)).status,200);
  const races=await Promise.allSettled([dispatch(),dispatch()]);
  assert.equal(races.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(writes,1);
  assert.equal((await (await call(opPath,{cookie:operator})).json()).operations[0].status,'submitted');

  const secondWorkspace = randomUUID();
  await db.query('INSERT INTO opsdeck_workspaces VALUES ($1,$2,$3)',[secondWorkspace,'other','Other']);
  await db.query("INSERT INTO opsdeck_memberships VALUES ($1,$2,'operator')",[secondWorkspace,viewerId]);
  const secondPath = '/team/api/workspaces/'+secondWorkspace;
  assert.equal((await call(secondPath+'/connections',{cookie:operator})).status,404);
  assert.equal((await call(secondPath+'/connections/'+info.id+'/refresh',{method:'POST',cookie:viewer})).status,404);
  assert.equal((await call(path+'/refresh/'+viewerId,{method:'DELETE',cookie:owner})).status,404);
  assert.equal((await call(path,{method:'PUT',cookie:owner,body:{token:'fixture-rejected-provider-token'}})).status,424);
  const old = (await db.query('SELECT * FROM opsdeck_connections WHERE id=$1',[info.id])).rows[0];
  assert.equal(initialVault.open(old),providerToken);
  assert.equal(old.id,info.id);
  const rotated = await call(path,{method:'PUT',cookie:owner,body:{token:nextToken}});
  assert.equal(rotated.status,200);
  assert.equal((await rotated.json()).connection.id,info.id);

  let entered, finish;
  const pending = new Promise(resolve => { entered = resolve; });
  const continuing = new Promise(resolve => { finish = resolve; });
  pauseInventory = async () => { entered(); await continuing; };
  const inFlight = call(path+'/refresh',{method:'POST',cookie:operator});
  await pending;
  assert.equal((await call(path+'/access/'+operatorId,{method:'DELETE',cookie:owner})).status,200);
  finish();
  assert.equal((await inFlight).status,404);
  pauseInventory = undefined;
  assert.deepEqual((await (await call(rootPath+'/connections',{cookie:operator})).json()).connections,[]);

  // Existing whole-Droplet grants coexist with selected servers from other accounts.
  const register = (id,account) => awsInventory.set(workspace.id+'/'+id,{
    workspace:workspace.id,id,label:id,region:'ap-south-1',roleArn:'arn:aws:iam::'+account+':role/Inventory',
    environment:'staging',externalId:'opsdeck-'+workspace.id+'-'+id
  });
  register('east','111111111111');
  register('west','222222222222');
  const enroll = registration => call(rootPath+'/connections',{method:'POST',cookie:owner,body:{provider:'aws',registration}});
  const listing = async cookie => (await (await call(rootPath+'/connections',{cookie})).json()).connections;
  assert.equal((await call(rootPath+'/aws-registrations',{cookie:viewer})).status,403);
  assert.equal((await enroll('unregistered')).status,404);
  awsDenied = true;
  assert.equal((await enroll('east')).status,424);
  awsDenied = false;
  const east = await enroll('east'), west = await enroll('west');
  assert.equal(east.status,201);
  assert.equal(west.status,201);
  assert.equal((await enroll('east')).status,409);
  const eastId = (await east.json()).connection.id, westId = (await west.json()).connection.id;
  const eastPath = rootPath+'/connections/'+eastId;
  const grantSelected = (cookie,serverIds) => call(eastPath+'/server-access/'+viewerId,{method:'PUT',cookie,body:{serverIds}});
  assert.equal((await grantSelected(viewer,['i-0'])).status,403);
  assert.equal((await call(eastPath+'/access/'+viewerId,{method:'PUT',cookie:owner})).status,200);
  assert.equal((await grantSelected(owner,['i-0'])).status,200);
  assert.equal((await grantSelected(owner,['unknown'])).status,400);
  assert.equal((await call(eastPath+'/refresh',{method:'POST',cookie:owner})).status,200);
  assert.equal((await call(eastPath+'/refresh',{method:'POST',cookie:viewer})).status,403);
  const viewerRows = await listing(viewer);
  assert.equal(viewerRows.length,2);
  const permitted = viewerRows.find(entry=>entry.id===eastId);
  assert.equal(permitted.count,1);
  assert.deepEqual(permitted.resources.map(server=>server.id),['i-0']);
  const ui = inventoryOverview(viewerRows,'viewer');
  assert.match(ui,/EC2 instance/);
  assert.match(ui,/staging-droplet/);
  assert.match(ui,/east-allowed/);
  assert.doesNotMatch(ui,/east-hidden|west-allowed|222222222222|data-act="(?:access|refresh|edit-servers)"/);
  assert.deepEqual(await (await call(rootPath+'/search?q=hidden',{cookie:viewer})).json(),{hits:[]});
  assert.equal((await (await call(rootPath+'/search?q=east-allowed',{cookie:viewer})).json()).hits.length,1);
  assert.equal((await call(secondPath+'/connections/'+eastId+'/server-access/'+viewerId,
    {method:'PUT',cookie:viewer,body:{serverIds:['i-1']}})).status,403);
  const doScope = path+'/server-access/'+viewerId;
  assert.equal((await call(doScope,{method:'PUT',cookie:owner,body:{serverIds:['12']}})).status,200);
  assert.equal((await listing(viewer)).find(entry=>entry.id===info.id).count,1);
  assert.deepEqual(await (await call(rootPath+'/search?q=private-droplet',{cookie:viewer})).json(),{hits:[]});
  assert.equal((await grantSelected(owner,[])).status,200);
  assert.equal((await listing(viewer)).length,1);
  assert.deepEqual(await (await call(rootPath+'/search?q=east-allowed',{cookie:viewer})).json(),{hits:[]});
  assert.equal((await call(eastPath,{method:'DELETE',cookie:owner})).status,200);
  assert.equal((await call(rootPath+'/connections/'+westId,{method:'DELETE',cookie:owner})).status,200);

  const newVault = createVault({active:'second',keys:{first:key1,second:randomBytes(32).toString('base64')}});
  assert.equal(await rekey(db,newVault),1);
  const resealed = (await db.query('SELECT * FROM opsdeck_connections WHERE id=$1',[info.id])).rows[0];
  assert.equal(resealed.key_version,'second');
  assert.equal(newVault.open(resealed),nextToken);
  const events = (await (await call(rootPath+'/audit',{cookie:owner})).json()).events;
  assert.ok(events.some(event => event.action==='connection.rotate' && event.outcome==='failure'));
  assert.ok(events.some(event => event.action==='connection.revoke'));
  assert.doesNotMatch(JSON.stringify(events),/fictional|never-return/);
  assert.equal((await call(rootPath+'/audit',{cookie:viewer})).status,403);
  assert.equal((await call(rootPath+'/members/'+viewerId,{method:'PATCH',cookie:owner,body:{role:null}})).status,400);
  assert.equal((await call(rootPath+'/members/'+viewerId,{method:'DELETE',cookie:owner})).status,200);
  assert.equal((await call(rootPath+'/connections',{cookie:viewer})).status,404);
  assert.equal((await call(search,{cookie:viewer})).status,404);
  assert.equal((await call('/auth/logout',{method:'POST',cookie:owner})).status,303);
  assert.equal((await call('/team/api/me',{cookie:owner})).status,401);
  assert.equal((await call(search,{cookie:owner})).status,401);
});


test('readiness hides database errors', async () => {
  const handler = createTeamHandler({
    origin,store:{ready:async () => { throw new Error('private database details'); }},
    oidc:{},vault:initialVault
  });
  const result = await handler(new Request(origin + '/healthz'));
  assert.equal(result.status,503);
  assert.deepEqual(await result.json(),{status:'unavailable'});
  assert.equal(result.headers.get('cache-control'),'no-store');
});
