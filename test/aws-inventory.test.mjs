import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DescribeInstancesCommand } from '@aws-sdk/client-ec2';
import { inventorySession, readInstances } from '../team/aws-inventory.mjs';
import { loadTargetRegistry } from '../team/target-registry.mjs';

const workspace = '11111111-1111-4111-8111-111111111111';
const entry = {workspace,id:'east',environment:'staging',label:'AWS East',region:'us-east-1',roleArn:'arn:aws:iam::123456789012:role/inventory'};

test('inventory registration binds trust and read-only session scope to the workspace, connection and region',async () => {
  const registry = rows=>loadTargetRegistry(JSON.stringify({targets:[],awsInventory:rows}));
  const {awsInventory} = await registry([entry]);
  const params = inventorySession(awsInventory.get(workspace+'/east'));
  assert.equal(params.ExternalId,'opsdeck-'+workspace+'-east');
  assert.equal(params.RoleArn,entry.roleArn);
  assert.deepEqual(JSON.parse(params.Policy).Statement,[{Effect:'Allow',Action:'ec2:DescribeInstances',
    Resource:'*',Condition:{StringEquals:{'aws:RequestedRegion':'us-east-1'}}}]);
  await assert.rejects(registry([entry,entry]));
  for (const overrides of [{roleArn:'*'},{region:'https://invalid.example'},{externalId:'override'}]) {
    await assert.rejects(registry([{...entry,...overrides}]));
  }
});

test('EC2 paging deduplicates server identity, projects inventory fields and rejects incomplete reads',async () => {
  const account = '123456789012';
  const reservation = {OwnerId:account,Instances:[{InstanceId:'i-1',InstanceType:'t3.micro',State:{Name:'running'},
    Tags:[{Key:'Name',Value:'web'},{Key:'internal',Value:'private'}]}]};
  const calls = [];
  const servers = await readInstances(entry,{send:async command=>{
    assert.ok(command instanceof DescribeInstancesCommand);
    calls.push(command.input.NextToken);
    return {NextToken:calls.length===1?'next':undefined,Reservations:[reservation]};
  }});
  assert.deepEqual(calls,[undefined,'next']);
  assert.deepEqual(servers,[{id:'i-1',name:'web',account,region:'us-east-1',state:'running',size:'t3.micro'}]);
  await assert.rejects(readInstances(entry,{send:async()=>({Reservations:[{...reservation,OwnerId:'999999999999'}]})}));
  await assert.rejects(readInstances(entry,{send:async()=>({NextToken:'again'})}));
});
