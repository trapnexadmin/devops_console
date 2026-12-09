import { icon } from './icons.js';
import { environmentNames, href as pageLink, org, panelHeading, select as picker, widgetNames } from './console-ui.js';
import { button, canBrowse, canManage, date, esc, inventoryOverview, table } from './team-inventory.js';
import { canOpen, navLink, pages, workspaceOverview } from './team-console.js';
import { consoleHash, inEnvironment, workspaceRoute } from './team-routes.js';
import { managedDatabaseDetail, managedDatabaseOverview } from './team-managed-databases.js';
import { mountSources } from './team-sources.js';
import { alertsPage, incidentPage, monitoringPage } from './team-monitoring.js';

const main = document.querySelector('#team-main');
const dialog = document.querySelector('#team-dialog');
let disposeSources;
let pageLoad;
let overviewTimer;
let incidentMinutes = 60;
const roles = ['admin','operator','viewer','auditor','approver'];
const state = { user:null, workspaces:[], workspace:null, environment:'all', page:'overview' };
const summaries = new Map();
const workflowReads = new Map();
const summaryRefreshMs = 45000;
const themes = ['dark','light','system'];
const preferencesKey = 'opsdeck.console.preferences.v1';
const preferences = readPreferences();
document.documentElement.dataset.theme = preferences.theme;
document.getElementById('team-brand').innerHTML = org();
document.getElementById('team-header-brand').innerHTML = org();
const options = (values, selected) => values.map(value => '<option' + (value === selected ? ' selected' : '') + '>' + esc(value) + '</option>').join('');
const workspacePath = (suffix,workspace = state.workspace) => '/team/api/workspaces/' + workspace.id + suffix;
const connectionPath = (id, suffix = '') => workspacePath('/connections/' + id + suffix);

function readPreferences() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem(preferencesKey)); } catch { /* Storage is optional. */ }
  return { theme:themes.includes(saved?.theme)?saved.theme:'dark',
    widgets:Array.isArray(saved?.widgets)?[...new Set(saved.widgets.filter(name=>typeof name==='string' && Object.hasOwn(widgetNames,name)))]:Object.keys(widgetNames) };
}
function savePreferences() {
  try { localStorage.setItem(preferencesKey,JSON.stringify(preferences)); } catch { /* Storage is optional. */ }
}
function changeScope(workspace,environment) {
  if (workspace?.id !== state.workspace?.id || environment !== state.environment) {
    summaries.clear();
    workflowReads.clear();
  }
  state.workspace = workspace;
  state.environment = environment;
}
const rememberSummary = (key,items) => summaries.set(key,{items,readAt:Date.now()});
function rememberSources(sources) {
  rememberSummary('sources',sources);
  const authorized = new Map(sources.filter(source=>source.canRead && source.available).map(source=>[source.id,source.revision]));
  for (const [id,record] of workflowReads) {
    if (authorized.get(id) !== record.revision || !authorized.has(id)) workflowReads.delete(id);
  }
}

async function api(path, method = 'GET', values, signal, background = false) {
  const response = await fetch(path,{
    method, cache:'no-store', headers:{ Accept:'application/json', ...(values ? { 'Content-Type':'application/json' } : {}),
      ...(background ? { 'X-OpsDeck-Refresh':'1' } : {}) },
    body:values ? JSON.stringify(values) : undefined,
    signal:signal ? AbortSignal.any([signal,AbortSignal.timeout(35000)]) : AbortSignal.timeout(25000)
  });
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw Object.assign(new Error('Unexpected server response (HTTP ' + response.status + ').'),{ status:response.status });
  }
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error || 'Request failed.'),{ status:response.status });
  return result;
}
const wrap = (title, description, inner) => '<section class="panel team-section">' + panelHeading(title,description) + '<div class="team-section-body">' + inner + '</div></section>';
function memberPanels({members,invitations}) {
  const memberRows = members.map(m => '<div class="team-member"><span>' + esc(m.email || m.id) + '</span><div class="team-controls">' +
    (m.role === 'owner' ? '<span>owner</span>' : '<select class="team-select" data-role-for="' + esc(m.id) +
      '" aria-label="Role for ' + esc(m.email || m.id) + '">' + options(roles,m.role) + '</select>' +
      button('change-role','Save role',m.id) + button('remove-member','Remove',m.id)) + '</div></div>').join('');
  const pending = invitations.map(invite => '<div class="team-member"><span>' + esc(invite.email) + ' · ' +
    esc(invite.role) + ' · ' + esc(date(invite.expires_at)) + '</span>' + button('cancel-invite','Revoke invitation',invite.email) + '</div>').join('');
  return wrap('Members','Invite users by the verified email on their identity provider.',
    '<form class="team-controls" id="invite-form" method="post"><label class="team-control"><span>Verified email</span>' +
    '<input type="email" name="email" required maxlength="254"></label><label class="team-control"><span>Role</span><select name="role">' +
    options(['operator','viewer','admin','auditor','approver'],'viewer') + '</select></label><button class="btn primary">Create invitation</button></form>' +
    '<div class="team-members">' + memberRows + '</div>' + (pending ? '<h3>Pending invitations</h3><div class="team-members">' + pending + '</div>' : ''));
}
function auditPanel(events) {
  return wrap('Audit events','Most recent workspace activity.',
    events.length ? table(['Time','Actor','Action','Target','Outcome','Read evidence'], events.map(e =>
      [date(e.occurred_at),e.email || e.actor_id,e.action,e.object_id,e.outcome,
        e.details?.correlationId ? [e.details.engine,e.details.object,
          e.details.elapsedMs != null ? e.details.elapsedMs+' ms' : '',e.details.correlationId].filter(Boolean).join(' · ') : '—'])) :
    '<p>No events recorded.</p>');
}
function updateChrome() {
  const {workspace,page,environment} = state;
  const sidebar = document.getElementById('team-sidebar');
  const crumb = document.getElementById('team-crumb');
  const scope = document.getElementById('team-scope');
  const mobile = document.getElementById('team-mobile-nav');
  document.querySelector('#team-header-brand .brand small').textContent = workspace ? 'Live workspace · '+workspace.role : 'Operations console';
  document.getElementById('application').classList.toggle('has-workspace',!!workspace);
  sidebar.hidden = crumb.hidden = scope.hidden = mobile.hidden = !workspace;
  if (!workspace) {
    document.getElementById('team-workspace').replaceChildren();
    document.getElementById('team-navigation').replaceChildren();
    crumb.replaceChildren();
    scope.replaceChildren();
    mobile.replaceChildren();
    return;
  }
  const active = document.activeElement?.id;
  const visible = Object.keys(pages).filter(name => canOpen(name,workspace.role));
  document.getElementById('team-workspace').innerHTML = '<span class="work-icon">'+icon('layers')+'</span><div><strong>'+
    esc(workspace.name)+'</strong><small>Live workspace · '+esc(workspace.role)+'</small></div>';
  const management = ['alerts','operations','audit','settings'];
  const menu = (items,label) => '<div class="nav-group"><div class="nav-label">'+label+'</div>'+items.map(name=>navLink(name,page)).join('')+'</div>';
  document.getElementById('team-navigation').innerHTML = menu(visible.filter(name=>!management.includes(name)),'WORKSPACE')+
    menu(visible.filter(name=>management.includes(name)),'MANAGEMENT');
  crumb.innerHTML = '<span>Workspace</span>'+icon('right',14)+'<strong>'+pages[page].label+'</strong>';
  scope.innerHTML = (canBrowse(workspace.role)?'<button class="search-btn" id="team-search" data-act="search" aria-label="Search workspace">'+
    icon('search',17)+'<span>Search workspace</span><kbd>Ctrl K</kbd></button>':'')+
    picker('workspace-select','Workspace',state.workspaces.map(w=>[w.id,w.name]),workspace.id)+
    picker('env-select','Environment',Object.entries(environmentNames),environment)+
    '<button class="icon-btn" id="theme-toggle" data-act="theme" aria-label="Change theme" title="Theme · '+preferences.theme+'">'+icon('sun',17)+'</button>';
  mobile.innerHTML = [['overview','Home'],['infrastructure','Resources'],['databases','Databases'],['deployments','Deploys']]
    .filter(([name])=>visible.includes(name)).map(([name,label])=>navLink(name,page,label)).join('')+
    '<button class="team-mobile-more" type="button" data-act="pages">'+icon('more',19)+'<span>More</span></button>';
  if (['workspace-select','env-select','theme-toggle'].includes(active)) document.getElementById(active)?.focus();
}
function pageFrame(page) {
  state.page = page;
  const keepReloadFocus = document.activeElement?.dataset.act === 'reload';
  updateChrome();
  const {label,description,unavailable} = pages[page];
  const reload = button('reload',page === 'overview' ? 'Reload overview' : 'Reload');
  const actions = page === 'overview' ? button('customize','Customize')+reload : unavailable ? '' : reload;
  main.innerHTML = '<div class="page-head"><div><h1>'+label+'</h1><p>'+description+'</p></div>'+
    (actions ? '<div class="head-actions">'+actions+'</div>' : '')+'</div>'+
    '<p role="status" class="team-feedback" id="team-status"></p><div id="team-content"></div>';
  if (keepReloadFocus) main.querySelector('[data-act="reload"]')?.focus({preventScroll:true});
  return document.getElementById('team-content');
}
function status(message, isError = false) {
  const note = document.querySelector('#team-status');
  if (note) {
    note.classList.toggle('team-error',isError);
    note.textContent = message;
  }
}
function clearPage() {
  clearInterval(overviewTimer);
  pageLoad?.abort();
  disposeSources?.();
  disposeSources = undefined;
  if (dialog.open) dialog.close();
  dialog.replaceChildren();
}
async function showOverview(content,{read,role,signal}) {
  const paint = (revalidated = false) => {
    const scoped = key => summaries.get(key)?.items.filter(item=>inEnvironment(item,state.environment));
    const sources = scoped('sources');
    const historySources = revalidated ? (sources??[]).filter(source=>source.canRead && source.available && !source.accessError) : [];
    const runs = historySources.flatMap(source=>{
      const record = workflowReads.get(source.id);
      return record?.revision===source.revision ? record.runs : [];
    }).sort((a,b)=>new Date(b.checkedAt)-new Date(a.checkedAt)).slice(0,4);
    content.innerHTML = workspaceOverview({role,sources,runs,connections:revalidated || canManage(role) ? scoped('connections') : undefined,widgets:preferences.widgets,
      monitoring:summaries.get('monitoring')?.items ?? null});
  };
  if (!canBrowse(role)) { paint(); return; }
  for (const [key,entry] of summaries) {
    if (Date.now()-entry.readAt >= summaryRefreshMs) summaries.delete(key);
  }
  if (summaries.size) { paint(); status('Refreshing workspace summary…'); }
  let pending = false;
  const refresh = async (background = false) => {
    if (signal.aborted || pending) return;
    pending = true;
    const keys = ['connections','sources','monitoring'];
    const paths = ['/connections','/sources','/monitoring?environment='+state.environment];
    const results = await Promise.allSettled(paths.map(path=>read(path,background)));
    pending = false;
    if (signal.aborted) return;
    if (results.some(result=>result.reason?.status===401)) return signedOut();
    for (const [i,result] of results.entries()) {
      const key = keys[i];
      if (result.status === 'fulfilled') {
        if (key === 'sources') rememberSources(result.value.sources);
        else if (key === 'monitoring') rememberSummary(key,result.value);
        else rememberSummary(key,result.value[key]);
      }
      else summaries.delete(key);
    }
    paint(true);
    status('');
  };
  await refresh();
  const refreshVisible = () => {
    if (!document.hidden && navigator.onLine && !dialog.open) void refresh(true);
  };
  if (!signal.aborted) {
    overviewTimer = setInterval(refreshVisible,summaryRefreshMs);
    document.addEventListener('visibilitychange',refreshVisible,{signal});
  }
}
async function showMonitoring(content,{page,route,read,role,workspace,signal}) {
  const suffix = route.incidentId ? '/'+route.incidentId : '';
  const path = '/'+page+suffix+'?environment='+state.environment+(route.incidentId?'&minutes='+incidentMinutes:'');
  let pending = false;
  const refresh = async (background = false) => {
    if (pending || signal.aborted) return;
    pending = true;
    try {
      const result = await read(path,background);
      if (signal.aborted) return;
      content.innerHTML = page === 'monitoring' ? monitoringPage(result) :
        route.incidentId ? incidentPage(result,role,incidentMinutes) : alertsPage(result,workspace.id);
      if (background) status('');
    } finally { pending = false; }
  };
  await refresh();
  const refreshVisible = () => {
    if (document.hidden || !navigator.onLine || dialog.open || content.contains(document.activeElement)) return;
    void refresh(true).catch(error=>{
      if (signal.aborted) return;
      if (error.status === 401) return signedOut();
      content.innerHTML = '<p class="panel team-empty" role="alert">'+esc(error.message)+'</p>';
    });
  };
  if (!signal.aborted) {
    overviewTimer = setInterval(refreshVisible,10000);
    document.addEventListener('visibilitychange',refreshVisible,{signal});
  }
}
async function loadPage({focus = false} = {}) {
  clearPage();
  const controller = new AbortController();
  pageLoad = controller;
  const {signal} = controller;
  const route = workspaceRoute(location.hash);
  const linked = route.workspaceId && state.workspaces.find(w => w.id === route.workspaceId);
  const workspace = linked || state.workspace;
  changeScope(workspace,workspace?.id===state.workspace?.id?state.environment:'all');
  if (!workspace) {
    updateChrome();
    main.innerHTML = '<section class="panel team-login"><h1>No workspace access</h1><p>Ask a workspace owner for an invitation.</p></section>';
    return;
  }
  const {role} = workspace;
  let page = route.page ?? 'databases';
  let content = pageFrame(page);
  if (focus) {
    window.scrollTo(0,0);
    main.focus({preventScroll:true});
  }
  if ((route.workspaceId && !linked) || !canOpen(page,role)) {
    content.innerHTML = '<p class="panel team-empty" role="alert">'+
      (route.sourceId ? 'This source is unavailable to you.' : route.incidentId ? 'This incident is unavailable to you.' :
        'Your workspace role does not include access to this page.')+'</p>';
    return;
  }
  if (pages[page].unavailable) {
    content.innerHTML = '<p class="panel team-empty">'+pages[page].unavailable+'</p>';
    return true;
  }
  content.innerHTML = '<p role="status">Loading workspace data…</p>';
  const read = (path,background) => api(workspacePath(path,workspace),'GET',undefined,signal,background);
  try {
    if (page === 'overview') {
      await showOverview(content,{read,role,signal});
    } else if (page === 'monitoring' || page === 'alerts') {
      await showMonitoring(content,{page,route,read,role,workspace,signal});
    } else if (page === 'operations') {
      const {operations,options} = await read('/operations');
      if (signal.aborted) return;
      const staging = inEnvironment({environment:'staging'},state.environment);
      content.innerHTML = wrap('Staging server requests','Approvals expire after 15 minutes. Approved requests can be dispatched by the staging executor.',
        !staging ? '<p>No operations in this environment.</p>' :
        options.flatMap(g=>g.actions.map(action=>button('request-operation',action+' · '+g.label+' · '+g.server,
          [g.connection,g.server,action].join('/')))).join('') +
        (operations.length ? operations.map(op=>'<article><p>'+esc(op.label)+' · '+esc(op.provider)+' · '+esc(op.server_id)+
          ' · '+esc(op.action)+' · '+esc(op.status)+(op.provider_reference?' · '+esc(op.provider_reference):'')+'</p><small>Request '+esc(op.id)+' · Requested by '+esc(op.requester)+' · Expires '+esc(date(op.expires_at))+'</small>'+
          (role==='approver' && op.status==='pending' ? button('approve-operation','Approve',op.id)+button('reject-operation','Reject',op.id) : '')+'</article>').join('') :
          '<p>No staging requests.</p>'));
    } else if (page === 'infrastructure') {
      const {connections} = await read('/connections');
      if (signal.aborted) return;
      rememberSummary('connections',connections);
      const scoped = connections.filter(item=>inEnvironment(item,state.environment));
      const selected = route.connectionId && scoped.find(item=>item.id===route.connectionId);
      content.innerHTML = route.connectionId && !selected ? '<p class="panel team-empty" role="alert">This connection is unavailable in this scope.</p>' :
        inventoryOverview(selected?[selected]:scoped,role,state.environment);
      if (route.connectionId) content.insertAdjacentHTML('beforeend','<a class="text-link" href="#/infrastructure">All infrastructure</a>');
    } else if (page === 'databases' && route.managedDatabaseId) {
      const {database} = await read('/managed-databases/'+route.managedDatabaseId+'?environment='+state.environment);
      if (signal.aborted) return;
      content.innerHTML = managedDatabaseDetail(database,workspace.id);
    } else if (page === 'databases' || page === 'deployments') {
      const managed = page==='databases' && !route.sourceId ?
        read('/managed-databases?environment='+state.environment).catch(error=>({error})) : null;
      const catalog = await read('/sources');
      const inventory = await managed;
      if (signal.aborted) return;
      rememberSources(catalog.sources);
      if (route.sourceId) {
        const source = catalog.sources.find(s => s.id === route.sourceId && inEnvironment(s,state.environment));
        if (!source) {
          content.innerHTML = '<p class="panel team-empty" role="alert">This source is unavailable to you.</p>';
          return;
        }
        const destination = source.provider === 'github' ? 'deployments' : 'databases';
        if (destination !== page) {
          page = destination;
          content = pageFrame(page);
        }
      }
      content.innerHTML = '<section id="team-sources" class="panel team-section" aria-label="'+pages[page].label+'"></section>';
      const sourcePanel = content.firstElementChild;
      if (inventory?.error?.status===401) return signedOut();
      if (inventory) sourcePanel.insertAdjacentHTML('beforebegin',inventory.error ?
        '<p class="panel team-empty" role="status">Managed database inventory is unavailable.</p>' :
        managedDatabaseOverview(inventory.databases,workspace.id,role));
      disposeSources = mountSources(sourcePanel,{workspace,view:page,catalog,selectedId:route.sourceId,environment:state.environment,
        api,onUnauthorized:signedOut,onCatalog:next=>rememberSources(next.sources),onHistory:(source,result)=>{
          workflowReads.set(source.id,{revision:source.revision,runs:result.runs.slice(0,4).map(run=>({
            workflow:run.workflow,ref:run.ref,status:run.status,conclusion:run.conclusion,checkedAt:result.checkedAt
          }))});
        }});
    } else if (page === 'audit') {
      const {events} = await read('/audit');
      if (signal.aborted) return;
      content.innerHTML = auditPanel(events);
    } else if (page === 'settings') {
      const integrations = wrap('Connections','Manage provider connections and source access.',
        '<div class="team-actions"><a class="btn" href="'+pageLink('infrastructure')+'">AWS and DigitalOcean</a>'+
        '<a class="btn" href="'+pageLink('databases')+'">Database sources</a><a class="btn" href="'+pageLink('deployments')+'">GitHub sources</a></div>');
      const [people,pending] = role === 'owner' ? await Promise.all([read('/members'),read('/invitations')]) : [];
      if (signal.aborted) return;
      content.innerHTML = integrations + (people ? memberPanels({...people,...pending}) : '');
    }
    return true;
  } catch (error) {
    if (signal.aborted) return;
    if (page === 'infrastructure') summaries.delete('connections');
    if (page === 'databases' || page === 'deployments') summaries.delete('sources');
    if (error.status === 401) return signedOut();
    content.innerHTML = '<section role="alert" class="panel team-empty"><h2>'+pages[page].label+
      ' unavailable</h2><p>'+esc(error.message)+' Use Reload to try again.</p></section>';
  }
}
function show(title, body) {
  dialog.innerHTML = '<div class="panel-head"><h2 id="team-dialog-title">' + esc(title) + '</h2>' +
    button('close','Close') + '</div><div class="team-dialog-body">' + body + '</div>';
  if (!dialog.open) dialog.showModal();
}
function openSearch() {
  show('Search workspace','<label class="sr-only" for="team-search-input">Connection, source or server</label>'+
    '<input id="team-search-input" class="search-input" type="search" maxlength="80" placeholder="Connection, source or server">'+
    '<div id="search-results" role="status">Enter at least two characters.</div>');
  const input = dialog.querySelector('input');
  const results = dialog.querySelector('#search-results');
  const path = workspacePath('/search');
  const environment = state.environment;
  const pageSignal = pageLoad.signal;
  let timer, request;
  async function search(query,signal) {
    results.textContent = 'Searching…';
    try {
      const {hits} = await api(path+'?'+new URLSearchParams({q:query,environment}),'GET',undefined,signal);
      if (signal.aborted) return;
      results.innerHTML = hits.length?hits.filter(hit=>consoleHash(hit.href)).map(hit=>
        '<a class="search-result" href="'+esc(hit.href)+'">'+icon('search',15)+'<span>'+esc(hit.label)+
        '</span><small>'+esc(hit.detail)+'</small></a>').join(''):'No matching resources in this scope.';
    } catch (error) {
      if (signal.aborted) return;
      if (error.status === 401) return signedOut();
      results.textContent = error.message;
    }
  }
  input.addEventListener('input',()=>{
    clearTimeout(timer);
    request?.abort();
    const query = input.value.trim();
    if (query.length < 2) { results.textContent = 'Enter at least two characters.'; return; }
    request = new AbortController();
    const signal = AbortSignal.any([pageSignal,request.signal]);
    timer = setTimeout(()=>void search(query,signal),250);
  });
  dialog.addEventListener('close',()=>{ clearTimeout(timer); request?.abort(); },{once:true});
  input.focus();
}
function customize(order = [...preferences.widgets,...Object.keys(widgetNames).filter(name=>!preferences.widgets.includes(name))],
  visible = preferences.widgets, focusWidget) {
  show('Customize dashboard','<form id="widget-form"><div class="widget-list">'+order.map((name,index)=>
    '<div class="widget-row"><label><input type="checkbox" name="widget" value="'+name+'"'+
    (visible.includes(name)?' checked':'')+'> '+widgetNames[name]+'</label><button type="button" class="btn" data-move="'+name+
    '" aria-label="Move '+widgetNames[name]+' up"'+(index?'':' disabled')+'>Move up</button></div>').join('')+
    '</div><button type="submit" class="btn primary">Save layout</button></form>');
  const form = dialog.querySelector('#widget-form');
  const selected = () => new FormData(form).getAll('widget');
  form.addEventListener('click',event=>{
    const name = event.target.closest('[data-move]')?.dataset.move;
    if (!name) return;
    const index = order.indexOf(name);
    [order[index-1],order[index]] = [order[index],order[index-1]];
    customize(order,selected(),name);
  });
  form.addEventListener('submit',event=>{
    event.preventDefault();
    preferences.widgets = selected();
    savePreferences();
    void loadPage();
  });
  if (focusWidget) form.querySelector('input[value="'+focusWidget+'"]').focus();
}
function connectionForm(id) {
  show(id ? 'Replace DigitalOcean token' : 'Connect DigitalOcean',
    '<form method="post" id="connection-form" class="team-form" data-id="' + esc(id) + '">' +
    '<p>Use a dedicated DigitalOcean token with Droplet read access and its required scopes.</p>' +
    (id ? '' : '<label class="team-control"><span>Connection label</span><input name="label" required maxlength="100"></label>' +
    '<label class="team-control"><span>Environment</span><select name="environment">' + options(['development','staging','production'],'staging') + '</select></label>') +
    '<label class="team-control"><span>API token</span><input type="password" name="token" autocomplete="new-password" required minlength="16" maxlength="512"></label>' +
    '<label class="team-control"><span>Token expiry (optional)</span><input type="datetime-local" name="expiresAt"></label>' +
    '<p class="team-feedback" id="form-status" role="alert"></p><button class="btn primary">Verify and save</button></form>');
}
async function runAction(target) {
  const { act, id } = target.dataset;
  if (act === 'close') return dialog.close();
  if (!state.workspace) return;
  if (act === 'reload') return loadPage();
  if (act === 'search') return openSearch();
  if (act === 'customize') return customize();
  if (act === 'theme') {
    preferences.theme = themes[(themes.indexOf(preferences.theme)+1)%themes.length];
    document.documentElement.dataset.theme = preferences.theme;
    savePreferences();
    return updateChrome();
  }
  if (act === 'pages') return show('Workspace pages','<nav aria-label="Workspace pages">'+
    Object.keys(pages).filter(name=>canOpen(name,state.workspace.role)).map(name=>navLink(name,state.page)).join('')+'</nav>');
  if (act === 'connect' || act === 'rotate') return connectionForm(id);
  target.disabled = true;
  const {signal} = pageLoad;
  try {
    if (act === 'request-operation') {
      const [connection,server,action] = id.split('/');
      await api(workspacePath('/operations'),'POST',{connection,server,action},signal);
    }
    if (act === 'approve-operation' || act === 'reject-operation') {
      await api(workspacePath('/operations/'+id+'/'+(act==='approve-operation'?'approved':'rejected')),'POST',undefined,signal);
    }
    if (act === 'connect-aws') {
      const {registrations,externalId} = await api(workspacePath('/aws-registrations'),'GET',undefined,signal);
      if (signal.aborted) return;
      const existing = registrations.map(entry =>
        '<form method="post" class="team-form" data-aws-registration="' + esc(entry.id) + '"><h3>' + esc(entry.label) +
        '</h3><p>' + esc(entry.environment) + ' · ' + esc(entry.region) + '</p><p>Read role <code>' + esc(entry.roleArn) +
        '</code></p><p>Trust policy external ID <code>' + esc(entry.externalId) + '</code></p>' +
        '<button class="btn primary">Verify role and connect</button><p role="alert"></p></form>').join('');
      const environments = Object.entries(environmentNames).filter(([value])=>value!=='all').map(([value,label])=>
        '<option value="'+value+'"'+(value===(state.environment==='all'?'staging':state.environment)?' selected':'')+'>'+esc(label)+'</option>');
      show('Connect AWS',existing+'<form method="post" class="team-form" data-aws-setup>'+
        '<h3>Connect a new EC2 inventory role</h3>'+
        '<p>Allow <code>sts:AssumeRole</code> on this ARN in the OpsDeck runtime role policy. In the target role trust policy, allow the runtime role and require the external ID below. Grant the target role <code>ec2:DescribeInstances</code> in the selected region.</p>'+
        '<label class="team-control">Trust policy external ID<input readonly value="'+esc(externalId)+'"></label>'+
        '<label class="team-control">IAM role ARN<input name="roleArn" placeholder="arn:aws:iam::123456789012:role/OpsDeckEc2Inventory" maxlength="512" required></label>'+
        '<label class="team-control">Label<input name="label" placeholder="AWS Mumbai" maxlength="100" required></label>'+
        '<label class="team-control">Region<input name="region" value="ap-south-1" maxlength="32" required></label>'+
        '<label class="team-control">Environment<select name="environment">'+environments.join('')+'</select></label>'+
        '<button class="btn primary">Verify new role and connect</button><p role="alert"></p></form>');
      return;
    }
    if (act === 'edit-servers') {
      const [connection,member] = id.split('/');
      const access = await api(connectionPath(connection,'/access'),'GET',undefined,signal);
      if (signal.aborted) return;
      const grants = new Set(access.serverGrants.filter(g=>g.user_id===member).map(g=>g.server_id));
      show('Choose servers for viewer','<form class="team-form" method="post" data-server-access="'+esc(id)+'">' +
        '<p>Saving replaces this viewer’s access to this connection. New servers require a separate grant.</p>' +
        access.resources.map(server=>'<label><input type="checkbox" name="server" value="'+esc(server.id)+'"'+
          (grants.has(String(server.id))?' checked':'')+'> '+esc(server.name)+' · '+esc(server.id)+'</label>').join('') +
        '<button class="btn primary">Save selected servers</button><p role="alert"></p></form>');
      return;
    }
    if (act === 'access') {
      const [current,{members}] = await Promise.all([
        api(connectionPath(id,'/access'),'GET',undefined,signal),
        api(workspacePath('/members'),'GET',undefined,signal)
      ]);
      if (signal.aborted) return;
      const list = members.filter(m => ['viewer','operator'].includes(m.role)).map(m => {
        const assigned = current.userIds.includes(m.id);
        const scoped = current.serverGrants.filter(g=>g.user_id===m.id).length;
        return '<div class="team-member"><span>' + esc(m.email || m.id) + ' · ' + esc(m.role) + ' · ' +
          (assigned ? 'All servers' : scoped ? scoped+' selected' : 'No access') + '</span>' +
          (m.role==='viewer' ? button('edit-servers','Choose servers',id+'/'+m.id) : '') +
          button(assigned ? 'revoke' : 'grant',assigned ? 'Revoke all' : 'Grant all servers',id + '/' + m.id) + '</div>';
      }).join('');
      show('Connection access',list || '<p>Invite a viewer or operator, then grant access here.</p>');
      return;
    }
    if (act === 'refresh') await api(connectionPath(id,'/refresh'),'POST');
    if (act === 'acknowledge-incident') {
      await api(workspacePath('/alerts/'+id+'/acknowledge?environment='+state.environment),'POST',undefined,signal);
    }
    if (act === 'assign-incident' || act === 'resolve-incident') {
      const action = act==='assign-incident'?'assigned':'resolved';
      await api(workspacePath('/alerts/'+id+'/'+action+'?environment='+state.environment),'POST',undefined,signal);
    }
    if (act === 'remove' && confirm('Remove this saved connection from OpsDeck?')) await api(connectionPath(id),'DELETE');
    if (act === 'grant' || act === 'revoke') {
      const [connection,member] = id.split('/');
      await api(connectionPath(connection,'/access/' + member),act === 'grant' ? 'PUT' : 'DELETE');
      dialog.close();
    }
    if (act === 'change-role') {
      const select = [...main.querySelectorAll('[data-role-for]')].find(el => el.dataset.roleFor === id);
      await api(workspacePath('/members/' + id),'PATCH',{ role:select.value });
    }
    if (act === 'remove-member' && confirm('Remove this member from the workspace?')) await api(workspacePath('/members/' + id),'DELETE');
    if (act === 'cancel-invite') await api(workspacePath('/invitations'),'DELETE',{ email:id });
    if (!signal.aborted) await loadPage();
  } catch (error) {
    if (signal.aborted) return;
    if (dialog.open) dialog.close();
    if (error.status === 401) signedOut();
    else {
      if (act === 'refresh' && !await loadPage()) return;
      status(error.message,true);
    }
  } finally { target.disabled = false; }
}
document.addEventListener('click',event => {
  if (event.target.closest('#team-dialog a[href^="#/"]')) dialog.close();
  if (event.target.closest('.skip')) {
    event.preventDefault();
    main.focus();
    return;
  }
  const button = event.target.closest('[data-act]');
  if (button) void runAction(button);
});
document.addEventListener('keydown',event=>{
  if ((!event.ctrlKey && !event.metaKey) || event.key.toLowerCase() !== 'k' || dialog.open || !canBrowse(state.workspace?.role)) return;
  event.preventDefault();
  openSearch();
});
document.addEventListener('change',event => {
  if (event.target.hasAttribute('data-incident-range')) {
    incidentMinutes = Number(event.target.value);
    void loadPage();
    return;
  }
  if (event.target.id === 'env-select') {
    changeScope(state.workspace,event.target.value);
    history.replaceState(null,'',pageLink(state.page));
    void loadPage();
    return;
  }
  if (event.target.id !== 'workspace-select') return;
  const workspace = state.workspaces.find(w => w.id === event.target.value);
  if (!workspace) return;
  changeScope(workspace,'all');
  const page = canOpen(state.page,workspace.role) ? state.page : 'overview';
  history.replaceState(null,'',pageLink(page));
  void loadPage();
});
window.addEventListener('hashchange',()=>{
  if (state.user) void loadPage({focus:true});
});
document.addEventListener('submit',async event => {
  const form = event.target;
  const monitorRule = form.hasAttribute('data-monitor-rule'), incidentNote = form.hasAttribute('data-incident-note');
  const awsSetup = form.hasAttribute('data-aws-setup');
  const awsForm = awsSetup || form.hasAttribute('data-aws-registration'), serverForm = form.hasAttribute('data-server-access');
  if (!awsForm && !serverForm && !monitorRule && !incidentNote && !['login-form','connection-form','invite-form'].includes(form.id)) return;
  event.preventDefault();
  const button = form.querySelector('button[type=submit],button');
  const signal = pageLoad?.signal;
  button.disabled = true;
  try {
    if (form.id === 'login-form') {
      const { location:destination } = await api(form.action,'POST',{returnTo:consoleHash(location.hash)});
      const authorize = new URL(destination);
      if (authorize.protocol !== 'https:') throw new Error('Invalid identity provider URL.');
      location.assign(authorize.href);
      return;
    }
    const values = Object.fromEntries(new FormData(form));
    if (awsForm || serverForm) {
      if (awsForm) {
        const binding = awsSetup ? {guided:values} : {registration:form.dataset.awsRegistration};
        await api(workspacePath('/connections'),'POST',{provider:'aws',...binding},signal);
      } else {
        const [connection,member] = form.dataset.serverAccess.split('/');
        await api(connectionPath(connection,'/server-access/'+member),'PUT',{serverIds:new FormData(form).getAll('server')},signal);
      }
      if (!signal?.aborted) { dialog.close(); await loadPage(); }
      return;
    }
    if (monitorRule) {
      const {silence,severity,noData} = values;
      const silenceUntil = silence==='keep' ? form.dataset.until||null :
        silence==='clear'?null:new Date(Date.now()+Number(silence)*60000).toISOString();
      await api(workspacePath('/monitoring/rules/'+form.dataset.id+'?environment='+state.environment),'PUT',{
        severity,noData,silenceUntil,emailEnabled:values.emailEnabled==='on',failureThreshold:Number(values.failureThreshold),
        recoveryThreshold:Number(values.recoveryThreshold),failureSeconds:Number(values.failureSeconds),cooldownSeconds:Number(values.cooldownSeconds)
      },signal);
      if (!signal?.aborted && await loadPage()) status('Alert rule saved.');
      return;
    }
    if (incidentNote) {
      await api(workspacePath('/alerts/'+form.dataset.id+'/noted?environment='+state.environment),'POST',{note:values.note},signal);
      if (!signal?.aborted && await loadPage()) status('Incident note saved.');
      return;
    }
    if (form.id === 'invite-form') {
      await api(workspacePath('/invitations'),'PUT',values);
      if (!signal?.aborted && await loadPage()) status('Invitation saved. Ask the invited user to sign in with that address.');
      return;
    }
    const id = form.dataset.id;
    if (values.expiresAt) values.expiresAt = new Date(values.expiresAt).toISOString();
    const input = form.querySelector('[name=token]');
    input.value = '';
    await api(id ? connectionPath(id) : workspacePath('/connections'),id ? 'PUT' : 'POST',{ ...values, token:values.token.trim() });
    if (!signal?.aborted) await loadPage();
  } catch (error) {
    if (signal?.aborted && form.id !== 'login-form') return;
    if (form.id === 'login-form') document.querySelector('#login-message').textContent = error.message;
    else if (error.status === 401) {
      if (dialog.open) dialog.close();
      signedOut();
    } else if (awsForm || serverForm) form.querySelector('[role=alert]').textContent = error.message;
    else if (form.id === 'connection-form') form.querySelector('#form-status').textContent = error.message;
    else status(error.message,true);
  } finally { button.disabled = false; }
});
function signedOut() {
  clearPage();
  changeScope(null,'all');
  Object.assign(state,{user:null,workspaces:[],page:'overview'});
  updateChrome();
  document.querySelector('#account').replaceChildren();
  main.replaceChildren(document.querySelector('#signed-out').content.cloneNode(true));
  const reason = new URL(location.href).searchParams.get('signIn');
  const message = {
    expired:'Sign-in expired. Please try again.',
    failed:'The identity provider could not verify this sign-in.',
    invite:'This identity has no active workspace invitation.'
  };
  if (Object.hasOwn(message,reason)) document.querySelector('#login-message').textContent = message[reason];
}
async function startConsole() {
  try {
    const result = await api('/team/api/me');
    state.user = result.user;
    state.workspaces = result.workspaces;
    changeScope(state.workspaces[0]??null,'all');
    document.getElementById('account').innerHTML = '<form method="post" action="/auth/logout"><button class="btn">Sign out</button></form>';
    await loadPage();
  } catch (error) {
    if (error.status === 401) signedOut();
    else main.textContent = navigator.onLine ? error.message : 'Workspace unavailable while offline.';
  }
}
const updateConnectivity = () => { document.getElementById('team-offline').hidden = navigator.onLine; };
window.addEventListener('offline',updateConnectivity);
window.addEventListener('online',()=>{ updateConnectivity(); void (state.user?loadPage():startConsole()); });
window.addEventListener('pagehide',event=>{ if (event.persisted) signedOut(); });
window.addEventListener('pageshow',event=>{ if (event.persisted) void startConsole(); });
updateConnectivity();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(()=>{});
await startConsole();
