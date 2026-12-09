import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { TeamError } from '../team/errors.mjs';
import { guidedDatabaseTarget, guidedLookup } from '../team/guided-connections.mjs';
import { createTeamHandler } from '../team/http.mjs';
import { createStore, migrate } from '../team/store.mjs';
import { createVault } from '../team/vault.mjs';

const postgres = {provider:'postgresql',label:'DO orders',environment:'staging',
  host:'orders.db.ondigitalocean.com',port:25060,database:'orders',username:'reader',
  objects:[{schema:'public',name:'orders',fields:['id']}]};
const mongo = {provider:'mongodb',label:'Atlas events',environment:'staging',
  host:'mongodb+srv://events.fixture.mongodb.net/?retryWrites=true',database:'events',username:'reader',
  objects:[{name:'events',fields:['_id']}]};

test('guided database settings only accept supported provider hosts and verified public socket addresses',async () => {
  const workspace = randomUUID();
  const target = await guidedDatabaseTarget(workspace,mongo);
  assert.equal(target.host,'events.fixture.mongodb.net');
  assert.equal(target.authSource,'admin');
  for (const host of ['127.0.0.1','events.mongodb.net.fixture.test','mongodb+srv://reader:password@events.mongodb.net',
    'mongodb+srv://events.mongodb.net@outside.mongodb.net','mongodb+srv://events.mongodb.net:27017']) {
    await assert.rejects(guidedDatabaseTarget(workspace,{...mongo,host}),{status:400});
  }
  await assert.rejects(guidedDatabaseTarget(workspace,postgres,postgres),/control-plane/);
  await assert.rejects(guidedDatabaseTarget(workspace,{...postgres,ca:'private text'}),/CA certificate/);
  const lookup = (host,addresses) => new Promise((resolve,reject) =>
    guidedLookup('.mongodb.net',async () => addresses)(host,{all:true},(error,result) => error ? reject(error) : resolve(result)));
  await assert.rejects(lookup('outside.example',['8.8.8.8']),{status:424});
  await assert.rejects(lookup('events.mongodb.net',['8.8.8.8','169.254.169.254']),{status:424});
  assert.deepEqual(await lookup('events.mongodb.net',['8.8.8.8']),[{address:'8.8.8.8',family:4}]);
});

const url = process.env.OPSDECK_TEST_DATABASE_URL;
test('empty workspace connects AWS and enrolls both databases with persistence and scoped access',
  {skip:!url},async t => {
    const root = new pg.Pool({connectionString:url});
    const schema = 'guided_'+randomBytes(8).toString('hex');
    const pool = new pg.Pool({connectionString:url,options:'-c search_path='+schema});
    t.after(async () => {
      await pool.end();
      try { await root.query('DROP SCHEMA '+schema+' CASCADE'); } finally { await root.end(); }
    });
    await root.query('CREATE SCHEMA '+schema);
    await migrate(pool,'Guided connections');
    const store = createStore(pool);
    const vault = createVault({active:'fixture',keys:{fixture:randomBytes(32).toString('base64')}});
    const {rows:[{id:workspace}]} = await pool.query('SELECT id FROM opsdeck_workspaces');
    const users = {};
    for (const role of ['owner','viewer']) {
      const id = randomUUID(), token = randomBytes(32).toString('base64url');
      await pool.query('INSERT INTO opsdeck_users VALUES ($1,$2,$3,NULL)',[id,'https://id.example',role]);
      await pool.query('INSERT INTO opsdeck_memberships VALUES ($1,$2,$3)',[workspace,id,role]);
      await store.saveSession(createHash('sha256').update(token).digest('hex'),id);
      users[role] = {id,cookie:'__Host-opsdeck_session='+token};
    }
    const alien = randomUUID();
    await pool.query("INSERT INTO opsdeck_workspaces VALUES ($1,'alien','Other workspace')",[alien]);
    await pool.query("INSERT INTO opsdeck_memberships VALUES ($1,$2,'viewer')",[alien,users.viewer.id]);

    const origin = 'https://app.example', password = 'fixture-reader-password';
    const observed = [];
    const reader = async (target,credential,operation) => {
      assert.equal(target.workspace,workspace);
      assert.equal(target.guided,true);
      observed.push({provider:target.provider,operation});
      if (credential !== password) throw new TeamError(424,'Database credentials rejected.');
      return operation==='query' ? {rows:[[1]]} : {objects:target.objects};
    };
    const options = {origin,store,vault,oidc:{},sourceAdapters:{postgresql:reader,mongodb:reader},
      listEc2:async target => {
        assert.equal(target.externalId,'opsdeck-guided-'+workspace);
        if (target.region==='us-east-1') throw new TeamError(424,'AWS EC2 inventory rejected.');
        return [{id:'i-1234567890abcdef0',account:'123456789012',region:target.region,name:'Orders'}];
      }};
    let handler = createTeamHandler(options);
    const base = '/team/api/workspaces/'+workspace;
    const request = (path,method = 'GET',body,role = 'owner',scope = base) => handler(new Request(origin+scope+path,{
      method,headers:{Cookie:users[role].cookie,Origin:origin,'Content-Type':'application/json'},body:body && JSON.stringify(body)
    }));
    assert.deepEqual((await (await request('/aws-registrations')).json()).registrations,[]);
    assert.deepEqual((await (await request('/sources')).json()).targets,[]);
    const aws = {provider:'aws',guided:{label:'AWS Mumbai',environment:'staging',region:'ap-south-1',
      roleArn:'arn:aws:iam::123456789012:role/OpsDeckInventory'}};
    assert.equal((await request('/connections','POST',aws,'viewer')).status,403);
    assert.equal((await request('/connections','POST',{...aws,guided:{...aws.guided,region:'us-east-1'}})).status,424);
    const awsResponse = await request('/connections','POST',aws);
    assert.equal(awsResponse.status,201);
    const {connection} = await awsResponse.json();
    assert.equal(connection.resources[0].region,'ap-south-1');
    assert.equal((await request('/connections','POST',aws)).status,409);

    const ids = [];
    for (const target of [postgres,mongo]) {
      assert.equal((await request('/sources/setup','POST',{target,password},'viewer')).status,403);
      assert.equal((await request('/sources/setup/test','POST',{target,password:'wrong'})).status,424);
      assert.equal((await request('/sources/setup/test','POST',{target,password})).status,200);
      assert.deepEqual((await (await request('/sources')).json()).sources.filter(source=>source.provider===target.provider),[]);
      const response = await request('/sources/setup','POST',{target,password});
      assert.equal(response.status,201);
      ids.push((await response.json()).id);
      assert.equal((await request('/sources/setup','POST',{target,password})).status,409);
    }

    // Another handler sees the same records through PostgreSQL without a registry or in-memory changes.
    handler = createTeamHandler(options);
    assert.equal((await request('/connections/'+connection.id+'/refresh','POST',{})).status,200);
    assert.equal((await request('/connections/'+connection.id+'/server-access/'+users.viewer.id,
      'PUT',{serverIds:[connection.resources[0].id]})).status,200);
    assert.equal((await (await request('/connections','GET',undefined,'viewer')).json()).connections.length,1);
    for (const [index,id] of ids.entries()) {
      const path = '/sources/'+id;
      const object = index === 0 ? 'public.orders' : 'events';
      assert.equal((await request(path+'/query','POST',{object})).status,403);
      assert.equal((await request(path+'/access/'+users.viewer.id,'PUT',{level:'query'})).status,200);
      assert.equal((await request(path+'/query','POST',{object:'unapproved'},'viewer')).status,403);
      assert.equal((await request(path+'/query','POST',{object},'viewer','/team/api/workspaces/'+alien)).status,404);
      assert.deepEqual((await (await request(path+'/query','POST',{object},'viewer')).json()).rows,[[1]]);
      assert.equal((await request(path,'PUT',{password})).status,200);
      const result = await pool.query('SELECT * FROM opsdeck_connections WHERE id=$1',[id]);
      assert.equal(vault.open(result.rows[0]),password);
      assert.equal(JSON.stringify(result.rows[0].guided_target).includes(password),false);
    }
    const catalog = await (await request('/sources')).json();
    assert.deepEqual(catalog.sources.map(item=>item.available),[true,true]);
    assert.equal(JSON.stringify(catalog).includes(password),false);
    assert.equal(JSON.stringify(catalog).includes('mongodb.net'),false);
    assert.equal(observed.filter(item=>item.operation==='query').length,2);
    const audit = await pool.query('SELECT * FROM opsdeck_audit_events');
    assert.equal(JSON.stringify(audit.rows).includes(password),false);
  });
