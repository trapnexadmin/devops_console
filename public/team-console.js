import { icon } from './icons.js';
import { href, metricTile, nav, panelHeading, widgetNames } from './console-ui.js';
import { canBrowse, canManage, date, esc, snapshotStatus, table } from './team-inventory.js';
import { endpointRows } from './team-monitoring.js';

export const canAudit = role => ['owner','auditor'].includes(role);

const descriptions = {
  overview:{ description:'Inventory, sources and deployment activity for the selected workspace.' },
  infrastructure:{ description:'EC2 instances and DigitalOcean Droplets by environment and connection.', permits:canBrowse },
  databases:{ description:'Inspect managed databases and explore separately enrolled PostgreSQL and MongoDB sources.', permits:canBrowse },
  deployments:{ description:'Inspect GitHub Actions runs and job attempts for enrolled repositories.', permits:canBrowse },
  storage:{ description:'Volume and storage snapshot operations.', unavailable:'Storage is not connected to this workspace.' },
  monitoring:{ description:'Endpoint availability and response times.', permits:canBrowse },
  alerts:{ description:'Investigate and acknowledge endpoint incidents.', permits:canBrowse },
  operations:{ description:'Track approved infrastructure and deployment changes.', permits:role=>['operator','approver','owner','admin','auditor'].includes(role) },
  audit:{ description:'Workspace-wide activity and read evidence.', permits:canAudit },
  settings:{ description:'Manage connections, members and workspace access.', permits:canManage }
};

export const pages = Object.fromEntries(nav.map(([name,label,icon])=>[name,{label,icon,...descriptions[name]}]));
export const canOpen = (page,role) => pages[page].permits?.(role) ?? true;

export function navLink(page,current,mobileLabel) {
  const selected = page === current;
  const style = mobileLabel ? (selected ? 'active' : '') : 'nav-link'+(selected?' selected':'');
  return '<a class="'+style+'" href="'+href(page)+'"'+(selected?' aria-current="page"':'')+'>'+
    icon(pages[page].icon,mobileLabel?19:18)+'<span>'+(mobileLabel || pages[page].label)+'</span></a>';
}

function metric(page,label,value,hint,accent) {
  return metricTile(label,value,esc(hint),pages[page].icon,accent,page);
}

function sourceCard(page,sources,role) {
  const deployments = page === 'deployments';
  const card = (value,hint) => metric(page,deployments?'Deployments':'Databases',value,hint,deployments?'blue':'teal');
  if (!sources) return card('—','Source list unavailable');
  const matching = sources.filter(s => (s.provider === 'github') === deployments);
  const visible = matching.filter(s => s.available && s.canRead);
  const attention = matching.some(s => !s.available || s.accessError);
  if (visible.length) return card(visible.length,attention?'A source needs attention':
    deployments?'Readable GitHub Actions sources':'Readable database sources');
  if (attention) return card('—','Source needs attention');
  if (matching.length) return card('—','Read grant required');
  return card('—',canManage(role)?'Not connected':'No sources shared');
}

function computeCard(connections,role) {
  const card = (value,hint) => metric('infrastructure','Compute instances',value,hint,'purple');
  if (!connections) return card('—','Inventory unavailable');
  if (!connections.length) return card('—',canManage(role)?'Not connected':'No connections shared');
  const ids = new Set(connections.flatMap(item=>item.resources.map(resource=>JSON.stringify([item.provider,resource.account,resource.region,resource.id]))));
  const hint = connections.some(item=>item.accessError)?'Provider check needs attention':
    connections.some(item=>item.resources.length<item.count)?'Partial inventory · visible instances':'Distinct instances in snapshots';
  return card(ids.size,hint);
}

function panel(title,description,page,body) {
  return '<section class="panel">'+panelHeading(title,description,
    '<a class="text-link" href="'+href(page)+'">View '+pages[page].label.toLowerCase()+'</a>')+
    '<div class="team-section-body">'+body+'</div></section>';
}
function inventoryRows(connections) {
  if (!connections?.length) return '<p class="team-empty">'+(connections?'No inventory in this scope.':'Inventory unavailable.')+'</p>';
  return '<div class="provider-list">'+connections.slice(0,5).map(item=>'<a class="provider-row" href="'+href('infrastructure',item.id)+'">'+
    '<span class="provider-logo do" aria-hidden="true">'+(item.provider==='aws'?'A':'D')+'</span><div><strong>'+esc(item.label)+'</strong><small>'+(item.provider==='aws'?'AWS · ':'DigitalOcean · ')+esc(item.environment)+
    ' · '+esc(item.resources.length)+' of '+esc(item.count)+' rows</small><small>Last successful check <time datetime="'+esc(item.checkedAt)+'">'+
    esc(date(item.checkedAt))+'</time></small><small>'+esc(snapshotStatus(item))+'</small></div><b aria-label="Servers">'+esc(item.count)+
    '</b><span class="provider-arrow">'+icon('right',15)+'</span></a>').join('')+'</div>';
}

export function workspaceOverview({connections,sources,role,widgets=Object.keys(widgetNames),runs=[],monitoring={monitors:[]}}) {
  const browse = canBrowse(role);
  const cards = browse ? computeCard(connections,role)+sourceCard('databases',sources,role)+
    sourceCard('deployments',sources,role) : '';
  const monitored = browse && monitoring?.monitors.length;
  const monitorHint = monitoring ? 'Not connected' : 'Summary unavailable';
  const panels = {
    health:browse ? panel('Service health','Latest endpoint checks','monitoring',monitored ?
      endpointRows(monitoring.monitors.slice(0,4)) : '<p class="team-empty">'+(monitoring ?
        'Monitoring is not connected.' : 'Monitoring summary unavailable.')+'</p>') : null,
    operations:browse?panel('Recent operations','GitHub workflow activity observed in this session','deployments',
      runs.length?table(['Workflow','Ref','Outcome','Observed'],runs.map(run=>[run.workflow,run.ref,
        run.conclusion||run.status,date(run.checkedAt)])):'<p class="team-empty">Open Deployments to read workflow history.</p>'):null,
    inventory:browse?panel('Resource inventory','Server snapshots by authorized connection','infrastructure',inventoryRows(connections)):null
  };
  const alertText = monitored ? monitoring.activeIncidents+' open endpoint '+(monitoring.activeIncidents===1?'incident':'incidents') :
    monitoring ? 'Alert collection is not connected.' : 'Alert summary unavailable.';
  const alerts = browse ? panel('Active alerts','Incident response','alerts','<p class="team-empty">'+esc(alertText)+'</p>') : '';
  const [first,...rest] = widgets.map(widget=>panels[widget]).filter(Boolean);
  const alertCard = browse ? metric('alerts','Active alerts',monitored?monitoring.activeIncidents:'—',
    monitored?'Open endpoint incidents':monitorHint,'orange') : '';
  return '<div class="metrics" aria-label="Workspace integrations">'+cards+alertCard+'</div>'+
    '<div class="overview-grid">'+(first||'')+alerts+'</div>'+
    (rest.length?'<div class="overview-grid lower">'+rest.join('')+'</div>':'');
}
