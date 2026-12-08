import { audit, inviteRoles, providerAdmins } from './store.mjs';
import { TeamError, requireRow } from './errors.mjs';

export function verifiedEmail(email) {
  if (typeof email !== 'string') return null;
  const value = email.trim().toLowerCase();
  return value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value : null;
}

export function memberActions(store) {
  return {
    list(actor, workspace) {
      return store.within(actor,workspace,providerAdmins,async db =>
        (await db.query(`SELECT u.id,u.email,m.role FROM opsdeck_memberships m
          JOIN opsdeck_users u ON u.id=m.user_id WHERE m.workspace_id=$1 ORDER BY u.email NULLS LAST,u.id`,[workspace])).rows);
    },
    invitations(actor, workspace) {
      return store.within(actor,workspace,['owner'],async db =>
        (await db.query('SELECT email,role,expires_at FROM opsdeck_invitations WHERE workspace_id=$1 AND expires_at>now() ORDER BY email',[workspace])).rows);
    },
    invite(actor, workspace, input) {
      const email = verifiedEmail(input?.email);
      const role = input?.role;
      if (!email || !inviteRoles.includes(role)) throw new TeamError(400,'Enter a valid email and role.');
      return store.within(actor,workspace,['owner'],async db => {
        await db.query(`INSERT INTO opsdeck_invitations VALUES ($1,$2,$3,now()+interval '7 days')
          ON CONFLICT (workspace_id,email) DO UPDATE SET role=EXCLUDED.role,expires_at=EXCLUDED.expires_at`,
        [workspace,email,role]);
        await audit(db,workspace,actor,'member.invited');
      });
    },
    cancelInvite(actor, workspace, input) {
      const email = verifiedEmail(input?.email);
      if (!email) throw new TeamError(400,'Enter a valid email.');
      return store.within(actor,workspace,['owner'],async db => {
        await db.query('DELETE FROM opsdeck_invitations WHERE workspace_id=$1 AND email=$2',[workspace,email]);
        await audit(db,workspace,actor,'member.invite_cancelled');
      });
    },
    change(actor, workspace, target, nextRole) {
      if (nextRole !== null && !inviteRoles.includes(nextRole)) throw new TeamError(400,'Choose a valid role.');
      return store.within(actor,workspace,['owner'],async db => {
        const { rows } = await db.query('SELECT role FROM opsdeck_memberships WHERE workspace_id=$1 AND user_id=$2 FOR UPDATE',
          [workspace,target]);
        const member = requireRow(rows[0],'Workspace member not found.');
        if (target === actor || member.role === 'owner') throw new TeamError(403,'The workspace owner cannot be changed here.');
        if (nextRole !== member.role) {
          await db.query(`UPDATE opsdeck_operations SET status='cancelled' WHERE workspace_id=$1 AND
            (requester=$2 OR reviewer=$2) AND status IN ('pending','approved')`,[workspace,target]);
        }
        if (nextRole === null) {
          await db.query('DELETE FROM opsdeck_memberships WHERE workspace_id=$1 AND user_id=$2',[workspace,target]);
        } else if (nextRole !== member.role) {
          await db.query('DELETE FROM opsdeck_server_grants WHERE workspace_id=$1 AND user_id=$2',[workspace,target]);
          await db.query('DELETE FROM opsdeck_connection_grants WHERE workspace_id=$1 AND user_id=$2',[workspace,target]);
          await db.query('UPDATE opsdeck_memberships SET role=$1 WHERE workspace_id=$2 AND user_id=$3',[nextRole,workspace,target]);
        }
        await audit(db,workspace,actor,nextRole === null ? 'member.removed' : 'member.role_changed',target);
      });
    },
    events(actor, workspace) {
      return store.within(actor,workspace,['owner','auditor'],async db =>
        (await db.query(`SELECT e.id,e.actor_id,u.email,e.action,e.object_id,e.outcome,e.occurred_at,e.details
          FROM opsdeck_audit_events e JOIN opsdeck_users u ON u.id=e.actor_id
          WHERE e.workspace_id=$1 ORDER BY e.id DESC LIMIT 100`,[workspace])).rows);
    }
  };
}
