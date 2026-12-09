import { EC2Client, DescribeInstancesCommand } from '@aws-sdk/client-ec2';
import { fromTemporaryCredentials } from '@aws-sdk/credential-providers';
import { TeamError } from './errors.mjs';

export function inventorySession({roleArn,region,externalId}) {
  return {
    RoleArn:roleArn, RoleSessionName:'opsdeck-inventory', ExternalId:externalId, DurationSeconds:900,
    Policy:JSON.stringify({Version:'2012-10-17',Statement:[{Effect:'Allow',Action:'ec2:DescribeInstances',
      Resource:'*',Condition:{StringEquals:{'aws:RequestedRegion':region}}}]})
  };
}

export async function readInstances(target, client) {
  const account = target.roleArn.split(':')[4];
  const instances = new Map(), pages = new Set();
  const abortSignal = AbortSignal.timeout(15000);
  let next;
  do {
    const page = await client.send(new DescribeInstancesCommand({MaxResults:500,NextToken:next}),{abortSignal});
    for (const reservation of page.Reservations ?? []) {
      if (reservation.OwnerId !== account) throw new Error('Unexpected resource account');
      for (const item of reservation.Instances ?? []) {
        if (!item.InstanceId) throw new Error('Missing instance ID');
        instances.set(item.InstanceId,{id:item.InstanceId,account,name:item.Tags?.find(tag=>tag.Key==='Name')?.Value || item.InstanceId,
          region:target.region,state:item.State?.Name || 'unknown',size:item.InstanceType || 'unknown'});
      }
    }
    next = page.NextToken;
    if (next && (pages.has(next) || pages.size >= 99)) throw new Error('Incomplete EC2 discovery');
    pages.add(next);
  } while (next);
  return [...instances.values()].sort((a,b)=>a.id.localeCompare(b.id));
}

export async function listEc2(target) {
  const config = {region:target.region,maxAttempts:2,requestHandler:{connectionTimeout:1500,requestTimeout:5000,throwOnRequestTimeout:true}};
  let credentials;
  try {
    credentials = await fromTemporaryCredentials({clientConfig:config,params:inventorySession(target)})();
  } catch {
    throw new TeamError(424,'AWS role assumption failed. Check the runtime role, target trust policy and external ID.');
  }
  const client = new EC2Client({...config,credentials});
  try { return await readInstances(target,client); }
  catch (error) {
    if (['AccessDenied','AccessDeniedException','UnauthorizedOperation','AuthFailure','ExpiredToken'].includes(error.name)) {
      throw new TeamError(424,'AWS accepted the role but denied EC2 inventory. Check ec2:DescribeInstances in the selected region.');
    }
    throw new TeamError(502,'AWS discovery did not complete.');
  } finally { client.destroy(); }
}
