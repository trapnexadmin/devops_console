import { escape as esc } from './console-ui.js';
export { esc };
export const date = value => value ? new Date(value).toLocaleString() : '—';
export const canManage = role => ['owner','admin'].includes(role);
export const canBrowse = role => canManage(role) || ['viewer','operator'].includes(role);
export const snapshotStatus = (item, now = Date.now()) => {
  if (item.accessError) return item.accessError;
  const checked = Date.parse(item.checkedAt);
  if (!Number.isFinite(checked)) return 'Last check unavailable';
  return now-checked > 15*60*1000 ? 'Stale snapshot' : 'Snapshot available';
};
export const button = (action,title,id = '') => '<button type="button" class="btn" data-act="' + action + '" data-id="' + esc(id) + '">' + esc(title) + '</button>';
export function table(headers, rows) {
  return '<div class="team-table"><table><thead><tr>' + headers.map(h => '<th scope="col">' + esc(h) + '</th>').join('') +
    '</tr></thead><tbody>' + rows.map(row => '<tr>' + row.map(v => '<td>' + esc(v) + '</td>').join('') + '</tr>').join('') + '</tbody></table></div>';
}

function connectionCard(item, role) {
  const { count, resources } = item;
  const aws = item.provider === 'aws';
  const provider = aws ? 'AWS' : 'DigitalOcean';
  const kind = aws ? 'EC2 instance' : 'Droplet';
  const controls = (canManage(role) || role === 'operator' ? button('refresh','Refresh from provider',item.id) : '') +
    (canManage(role) ? button('access','Member access',item.id) + (aws ? '' : button('rotate','Replace token',item.id)) + button('remove','Disconnect',item.id) : '');
  return '<article class="panel team-connection"><header><div><h4>' + esc(item.label) + '</h4>' +
    '<p class="team-source">' + provider + ' · Last successful check <time datetime="' + esc(item.checkedAt) + '">' + esc(date(item.checkedAt)) + '</time></p></div>' +
    '<p class="team-count"><strong>' + esc(count) + '</strong> ' + kind + (count === 1 ? '' : 's') + '</p></header>' +
    (item.accessError ? '<p class="team-warning">Provider check failed: ' + esc(item.accessError) + '. Showing the last successful snapshot.</p>' :
      snapshotStatus(item)==='Stale snapshot' ? '<p class="team-warning">Stale snapshot · Last check was over 15 minutes ago.</p>' : '') +
    (count === 0 ? '<p class="team-empty">The provider returned no ' + kind + 's on this check.</p>' :
      '<p class="team-coverage">' + esc(resources.length) + ' of ' + esc(count) + ' rows shown' +
      (resources.length < count ? ' · Partial inventory' : '') + '</p>' +
      table([kind,'ID',...(aws ? ['AWS account'] : []),'Region','Status',aws ? 'Instance type' : 'Plan'],
        resources.map(r => [r.name,r.id,...(aws ? [r.account] : []),r.region,r.state,r.size]))) +
    (controls || item.credentialExpiresAt ? '<footer>' +
      (controls ? '<div class="team-actions">' + controls + '</div>' : '') +
      (item.credentialExpiresAt ? '<small>Token expires ' + esc(date(item.credentialExpiresAt)) + '</small>' : '') + '</footer>' : '') + '</article>';
}

export function inventoryOverview(connections, role, environment = 'all') {
  const allowed = canBrowse(role);
  const groups = new Map();
  if (allowed) for (const item of connections) {
    if (!groups.has(item.environment)) groups.set(item.environment,[]);
    groups.get(item.environment).push(item);
  }
  const body = Array.from(groups.keys()).sort().map(environment =>
    '<section class="team-environment"><h3>' + esc(environment) + '</h3>' +
    groups.get(environment).map(item => connectionCard(item,role)).join('') + '</section>').join('');
  const empty = !allowed ? 'Your workspace role does not include inventory access.' : environment !== 'all' ?
    'No authorized infrastructure connections in this environment.' :
    canManage(role) ? 'No infrastructure connections configured. Connect an account to see its inventory.' :
      'No connections shared with you. Ask a workspace admin to grant member access on a connection.';
  return '<section aria-label="Cloud inventory" class="team-inventory"><div class="team-inventory-head"><h2>Cloud inventory</h2>' +
    (canManage(role) ? button('connect','Connect DigitalOcean') + button('connect-aws','Connect AWS') : '') + '</div>' +
    (body || '<p class="panel team-empty">' + empty + '</p>') + '</section>';
}
