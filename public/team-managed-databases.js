import { panelHeading } from './console-ui.js';
import { button, date, esc, table } from './team-inventory.js';

const providerName = item => item.provider==='rds' ? 'AWS RDS' : 'DigitalOcean';
const engineName = item => item.engine==='postgresql' ? 'PostgreSQL' : 'MongoDB';
const panel = (title,description,body) => '<section class="panel team-section">'+panelHeading(title,description)+
  '<div class="team-section-body">'+body+'</div></section>';

export function managedDatabaseOverview(databases,workspace,role) {
  const rows = databases.map(item=>'<a class="provider-row" href="#/databases/'+esc(workspace)+'/'+esc(item.id)+'">'+
    '<div><strong>'+esc(item.label)+'</strong><small>'+providerName(item)+' · '+engineName(item)+' · '+esc(item.environment)+
    '</small></div><span>View details</span></a>').join('');
  return panel('Managed databases','AWS RDS and DigitalOcean databases enrolled in this workspace.',
    rows ? '<div class="provider-list">'+rows+'</div>' :
      '<p>'+(['owner','admin'].includes(role)?'No managed databases are registered in this scope.':'No managed databases have been shared with you in this scope.')+'</p>');
}

export function managedDatabaseDetail(database,workspace) {
  const {backups} = database;
  const backupRows = backups.state==='not-supported' ? '<p>Backup details are unavailable through this inventory adapter.</p>' :
    backups.state==='unavailable' ? '<p class="team-warning">'+esc(backups.reason)+'</p>' :
      backups.items.length ? (backups.truncated?'<p>Showing part of the provider backup history.</p>':'')+
        table(['Created','Backup','Type','Status','Size'],backups.items.map(item=>[
          date(item.createdAt),item.id??'—',item.kind??'—',item.status??'—',
          item.size===null?'—':item.size+' '+item.sizeUnit
        ])) : '<p>The provider returned no backups.</p>';
  const values = [
    ['Provider name',database.name],['Provider resource ID',database.resourceId],['Region',database.region],['State',database.status],
    ['Engine version',database.version],['Plan',database.plan],['Topology',database.topology],
    ['Allocated storage',database.storage===null ? null : database.storage+' '+database.storageUnit],
    ['Maintenance window',database.maintenance],['Backup retention',database.retentionDays===null?null:database.retentionDays+' days'],
    ['Latest restorable time',database.latestRestorableAt?date(database.latestRestorableAt):null]
  ].filter(([,value])=>value!=null);
  return '<div class="team-actions"><a class="text-link" href="#/databases">All databases</a>'+
    button('reload','Refresh details')+'</div>'+
    panel(database.label,providerName(database)+' · '+engineName(database)+' · '+database.environment,
      '<p>Checked <time datetime="'+esc(database.checkedAt)+'">'+esc(date(database.checkedAt))+'</time></p>'+
      table(['Property','Value'],values)+
      (database.sourceId ? '<p><a class="btn" href="#/sources/'+esc(workspace)+'/'+esc(database.sourceId)+'">Open data explorer</a></p>' : ''))+
    panel(database.provider==='rds'?'RDS snapshots':'Backup history','',backupRows);
}
