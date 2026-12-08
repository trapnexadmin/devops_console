import { transaction } from './store.mjs';
import { EC2Client, StartInstancesCommand, StopInstancesCommand, RebootInstancesCommand } from '@aws-sdk/client-ec2';
import { fromTemporaryCredentials } from '@aws-sdk/credential-providers';
import { readFile } from 'node:fs/promises';

export async function executeApproved(pool,id,grants,binding,dispatch=sendAction) {
  const op = await transaction(pool,async db=>{
    const {rows:[row]}=await db.query(`SELECT o.*,r.server FROM opsdeck_operations o
      JOIN opsdeck_connections c ON (c.workspace_id,c.id,c.provider)=(o.workspace_id,o.connection_id,o.provider)
      JOIN opsdeck_connection_grants g ON (g.workspace_id,g.connection_id,g.user_id)=(o.workspace_id,o.connection_id,o.requester)
      JOIN opsdeck_memberships m ON (m.workspace_id,m.user_id)=(o.workspace_id,o.requester)
      JOIN opsdeck_memberships a ON (a.workspace_id,a.user_id)=(o.workspace_id,o.reviewer)
      CROSS JOIN LATERAL jsonb_array_elements(c.resources) r(server)
      WHERE o.id=$1 AND o.status='approved' AND o.expires_at>clock_timestamp()
        AND c.environment='staging' AND m.role='operator' AND a.role='approver' AND r.server->>'id'=o.server_id
      FOR UPDATE OF o FOR SHARE OF c,m,a`,[id]);
    if (!row || binding.workspace!==row.workspace_id || binding.connection!==row.connection_id ||
        binding.provider!==row.provider || !grants.some(g=>g.workspace===row.workspace_id && g.operator===row.requester &&
          g.connection===row.connection_id && g.server===row.server_id && g.actions.includes(row.action))) {
      throw new Error('Approval, current access or executor binding unavailable.');
    }
    if (row.provider==='aws' && (binding.region!==row.server.region ||
        !/^arn:aws:iam::[0-9]{12}:role\/[\w/+=,.@-]+$/.test(binding.roleArn) ||
        binding.roleArn.split(':')[4]!==row.server.account)) throw new Error('Inventory account or region mismatch.');
    await db.query("UPDATE opsdeck_operations SET status='dispatching' WHERE id=$1",[id]);
    return row;
  });
  // Commit the claim before contacting the provider. Never replay a lost response.
  let reference;
  try { reference=await dispatch(op,binding); }
  catch {
    await pool.query("UPDATE opsdeck_operations SET status='uncertain' WHERE id=$1 AND status='dispatching'",[id]);
    throw new Error('Provider outcome requires reconciliation.');
  }
  await pool.query("UPDATE opsdeck_operations SET status='submitted',provider_reference=$2 WHERE id=$1 AND status='dispatching'",[id,reference]);
  return reference;
}

async function sendAction(op,binding) {
  if (op.provider==='digitalocean') {
    const token=(await readFile(binding.tokenFile,'utf8')).trim();
    const type={start:'power_on',stop:'shutdown',reboot:'reboot'}[op.action];
    const response=await fetch('https://api.digitalocean.com/v2/droplets/'+encodeURIComponent(op.server_id)+'/actions',{
      method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify({type})
    });
    if (!response.ok) throw new Error('Provider request failed.');
    const {action}=await response.json();
    if (!action?.id) throw new Error('Missing provider receipt.');
    return String(action.id);
  }
  const commands={start:StartInstancesCommand,stop:StopInstancesCommand,reboot:RebootInstancesCommand};
  const Command=commands[op.action];
  const {region,roleArn}=binding;
  const resource='arn:aws:ec2:'+region+':'+op.server.account+':instance/'+op.server_id;
  const policy={Version:'2012-10-17',Statement:[{Effect:'Allow',Action:'ec2:'+Command.name.replace('Command',''),Resource:resource}]};
  const credentials=fromTemporaryCredentials({clientConfig:{region},params:{RoleArn:roleArn,DurationSeconds:900,
    RoleSessionName:'opsdeck-staging',ExternalId:'opsdeck-'+op.workspace_id+'-'+op.connection_id,Policy:JSON.stringify(policy)}});
  const client=new EC2Client({region,credentials,maxAttempts:1});
  try {
    const response=await client.send(new Command({InstanceIds:[op.server_id]}),{abortSignal:AbortSignal.timeout(15000)});
    if (!response.$metadata.requestId) throw new Error('Missing provider receipt.');
    return response.$metadata.requestId;
  } finally {client.destroy();}
}
