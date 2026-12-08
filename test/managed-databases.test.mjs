import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DescribeDBInstancesCommand, DescribeDBSnapshotsCommand } from '@aws-sdk/client-rds';
import { readDigitalOceanDatabase,readRdsDatabase,rdsInventorySession } from '../team/managed-database-providers.mjs';
import { loadTargetRegistry } from '../team/target-registry.mjs';
import { managedDatabaseDetail,managedDatabaseOverview } from '../public/team-managed-databases.js';
import { workspaceRoute } from '../public/team-routes.js';

const workspace = '11111111-1111-4111-8111-111111111111';
const account = '123456789012';
const rds = {id:'rds-reporting',workspace,label:'RDS reporting',environment:'staging',provider:'rds',engine:'postgresql',
  roleArn:'arn:aws:iam::'+account+':role/opsdeck-database-read',region:'ap-south-1',instanceIdentifier:'reporting',
  resourceId:'db-ABCDEFGHIJK1234567890'};
const ocean = {id:'do-reporting',workspace,label:'DO reporting',environment:'staging',provider:'digitalocean',engine:'postgresql',
  resourceId:'22222222-2222-4222-8222-222222222222',tokenFile:'/run/secrets/database-reader'};
const compile = (managedDatabases,targets=[]) => loadTargetRegistry(JSON.stringify({targets,managedDatabases}));

test('managed registry pins resource identities and constrains the AWS session to read actions',async () => {
  const registry = await compile([rds,ocean]);
  assert.equal(registry.managedDatabases.size,2);
  const session = rdsInventorySession(registry.managedDatabases.get(workspace+'/'+rds.id));
  assert.equal(session.ExternalId,'opsdeck-db-'+workspace+'-'+rds.id);
  assert.deepEqual(JSON.parse(session.Policy).Statement,[{Effect:'Allow',
    Action:['rds:DescribeDBInstances','rds:DescribeDBSnapshots'],Resource:'*',
    Condition:{StringEquals:{'aws:RequestedRegion':'ap-south-1'}}}]);
  for (const rows of [[rds,{...rds,id:'duplicate'}],[{...rds,resourceId:'reporting'}],[{...rds,engine:'mongodb'}],
    [{...ocean,token:'untrusted'}],[{...ocean,tokenFile:'../token'}],[{...ocean,readers:['all']}],[{...rds,sourceTarget:'missing'}]]) {
    await assert.rejects(compile(rows),/Invalid OPSDECK_TARGET_REGISTRY/);
  }
});

test('RDS verifies the immutable resource and returns only its own paginated snapshots',async () => {
  const root = 'arn:aws:rds:ap-south-1:'+account+':';
  const instance = {DBInstanceIdentifier:'reporting',DbiResourceId:rds.resourceId,DBInstanceArn:root+'db:reporting',
    Engine:'postgres',DBInstanceStatus:'available',EngineVersion:'16',Endpoint:{Address:'db.example',Port:5432},
    MasterUsername:'private-admin',BackupRetentionPeriod:7,MultiAZ:true};
  const snapshot = {DBSnapshotIdentifier:'snapshot-one',DbiResourceId:rds.resourceId,
    DBSnapshotArn:root+'snapshot:snapshot-one',SnapshotType:'automated',Status:'available',AllocatedStorage:32,
    SnapshotCreateTime:new Date('2026-12-01T10:00:00Z')};
  const requests = [];
  const details = await readRdsDatabase(rds,{send:async cmd=>{
    if (cmd instanceof DescribeDBInstancesCommand) {
      assert.equal(cmd.input.DBInstanceIdentifier,'reporting');
      return {DBInstances:[instance]};
    }
    assert.ok(cmd instanceof DescribeDBSnapshotsCommand);
    assert.equal(cmd.input.DbiResourceId,rds.resourceId);
    requests.push(cmd.input.Marker);
    if (!cmd.input.Marker) return {DBSnapshots:[snapshot,{...snapshot,DBSnapshotArn:'arn:aws:rds:ap-south-1:000000000000:snapshot:unrelated'}],Marker:'second'};
    return {DBSnapshots:[snapshot,{...snapshot,DBSnapshotIdentifier:'snapshot-two',DBSnapshotArn:root+'snapshot:snapshot-two',SnapshotType:'manual',
      SnapshotCreateTime:new Date('2026-12-02T10:00:00Z')}]};
  }},new AbortController().signal);
  assert.deepEqual(requests,[undefined,'second']);
  assert.deepEqual(details.backups.items.map(i=>i.id),['snapshot-two','snapshot-one']);
  assert.equal(details.retentionDays,7);
  assert.equal(details.topology,'Multi-AZ');
  assert.doesNotMatch(JSON.stringify(details),/private-admin|unrelated/);
  await assert.rejects(readRdsDatabase(rds,{send:async()=>({DBInstances:[{...instance,DbiResourceId:'db-REPLACED'}]})},
    new AbortController().signal),/differs from the registration/);
});

test('DigitalOcean projects only approved fields and keeps cluster details when backup permission is denied',async () => {
  const signal = new AbortController().signal, paths = [];
  const cluster={id:ocean.resourceId,name:'reporting',engine:'pg',version:'16',region:'blr1',status:'online',
    connection:{host:'reports.example',port:25060,password:'personal-password',uri:'postgres://private'},
    private_connection:{host:'internal.example',port:25060,password:'other-secret'}};
  const payload = await readDigitalOceanDatabase(ocean,'fixture-token',signal,async (url,options)=>{
    const path = new URL(url);
    assert.equal(path.origin,'https://api.digitalocean.com');
    assert.equal(options.method,'GET');
    assert.equal(options.redirect,'error');
    paths.push(path.pathname);
    return paths.length===1 ? Response.json({database:cluster}) : Response.json({message:'private-error'},{status:403});
  });
  assert.deepEqual(paths,['/v2/databases/'+ocean.resourceId,'/v2/databases/'+ocean.resourceId+'/backups']);
  assert.equal(payload.status,'online');
  assert.equal(payload.backups.state,'unavailable');
  assert.doesNotMatch(JSON.stringify(payload),/personal-password|other-secret|private-error|postgres:\/\//);
  const history = await readDigitalOceanDatabase(ocean,'fixture-token',signal,async url=>
    url.endsWith('/backups') ? Response.json({backups:[{created_at:'2026-12-03T00:00:00Z',size_gigabytes:1.25}]}) :
      Response.json({database:cluster}));
  assert.deepEqual(history.backups.items.map(({size,sizeUnit})=>[size,sizeUnit]),[[1.25,'GB']]);
});

test('managed database views use workspace routes and escape provider fields',()=>{
  assert.deepEqual(workspaceRoute('#/databases/'+workspace+'/'+rds.id),
    {page:'databases',workspaceId:workspace,managedDatabaseId:rds.id});
  assert.equal(workspaceRoute('#/databases/'+workspace+'/../reports').page,'overview');
  const list=managedDatabaseOverview([rds,ocean],workspace,'owner');
  assert.match(list,/AWS RDS/);
  assert.match(list,/DigitalOcean/);
  const html=managedDatabaseDetail({...rds,label:'<testing>',status:'<script>',checkedAt:'2026-12-02T00:00:00Z',
    storage:null,retentionDays:null,sourceId:'55555555-5555-4555-8555-555555555555',
    backups:{state:'available',items:[],truncated:false}},workspace);
  assert.match(html,/Open data explorer/);
  assert.match(html,/&lt;testing&gt;/);
  assert.doesNotMatch(html,/<script>/);
});
