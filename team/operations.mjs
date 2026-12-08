import { randomUUID } from 'node:crypto';
import { audit } from './store.mjs';
import { TeamError, requireRow } from './errors.mjs';

const roles = ['owner','admin','approver','operator','auditor'];
export function operationActions(store, grants = []) {
  async function options(db,workspace,user) {
    const result = [];
    for (const grant of grants.filter(g=>g.workspace===workspace && g.operator===user)) {
      const {rows} = await db.query(`SELECT c.label,c.provider FROM opsdeck_connections c
        JOIN opsdeck_connection_grants g ON (g.workspace_id,g.connection_id)=(c.workspace_id,c.id)
        JOIN opsdeck_memberships m ON (m.workspace_id,m.user_id)=(g.workspace_id,g.user_id)
        WHERE c.workspace_id=$1 AND c.id=$2 AND g.user_id=$3 AND m.role='operator'
          AND c.environment='staging' AND c.provider IN ('aws','digitalocean')
          AND EXISTS (SELECT FROM jsonb_array_elements(c.resources) r WHERE r->>'id'=$4)
        FOR SHARE OF c,m`,[workspace,grant.connection,user,grant.server]);
      if (rows.length) result.push({...grant,...rows[0]});
    }
    return result;
  }
  return {
    list(actor,workspace) {
      return store.within(actor,workspace,roles,async (db,role)=>{
        const {rows} = await db.query(`SELECT id,provider,label,server_id,action,requester,reviewer,created_at,expires_at,provider_reference,
          CASE WHEN status IN ('approved','pending') AND expires_at<=now() THEN 'expired' ELSE status END AS status
          FROM opsdeck_operations WHERE workspace_id=$1 AND ($2 OR requester=$3)
          ORDER BY created_at DESC LIMIT 100`,[workspace,role!=='operator',actor]);
        return {operations:rows,options:role==='operator'?await options(db,workspace,actor):[]};
      });
    },
    request(actor,workspace,input) {
      return store.within(actor,workspace,['operator'],async db=>{
        const grant = (await options(db,workspace,actor)).find(g=>g.connection===input.connection &&
          g.server===input.server && g.actions.includes(input.action));
        if (!grant) throw new TeamError(403,'This staging server action is unavailable.');
        const id=randomUUID();
        await db.query(`INSERT INTO opsdeck_operations
          (id,workspace_id,connection_id,server_id,provider,label,action,requester)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,[id,workspace,grant.connection,grant.server,grant.provider,grant.label,input.action,actor]);
        await audit(db,workspace,actor,'operation.requested',id);
        return {id};
      });
    },
    review(actor,workspace,id,decision) {
      return store.within(actor,workspace,['approver'],async db=>{
        const {rows} = await db.query('SELECT * FROM opsdeck_operations WHERE workspace_id=$1 AND id=$2 FOR UPDATE',[workspace,id]);
        const op=requireRow(rows[0]);
        if (op.requester===actor) throw new TeamError(403,'A different member must review this request.');
        if (decision==='approved' && !(await options(db,workspace,op.requester)).some(g=>g.connection===op.connection_id &&
            g.server===op.server_id && g.actions.includes(op.action))) throw new TeamError(403,'Requester access changed.');
        const updated=await db.query(`UPDATE opsdeck_operations SET status=$1,reviewer=$2
          WHERE id=$3 AND status='pending' AND expires_at>clock_timestamp()`,[decision,actor,id]);
        if (!updated.rowCount) throw new TeamError(409,'Request already reviewed or expired.');
        await audit(db,workspace,actor,'operation.'+decision,id);
        return {id,status:decision};
      });
    }
  };
}
