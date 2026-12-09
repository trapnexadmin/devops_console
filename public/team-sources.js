import { canManage, date, esc, snapshotStatus, table } from './team-inventory.js';
import { inEnvironment } from './team-routes.js';
import { environmentNames } from './console-ui.js';

const names = {postgresql:'PostgreSQL',mongodb:'MongoDB',github:'GitHub Actions'};
const github = source => source?.provider === 'github';
const display = value => value === undefined ? '' : typeof value === 'string' ? value : JSON.stringify(value);
const command = (key,title,disabled = false) => '<button type="button" class="btn" data-source-action="'+key+'"'+(disabled?' disabled':'')+'>'+esc(title)+'</button>';
const option = (value,title,selected) => '<option value="'+esc(value)+'"'+(selected?' selected':'')+'>'+esc(title)+'</option>';
const block = value => '<pre class="source-code">'+esc(JSON.stringify(value,null,2))+'</pre>';
const qualified = obj => obj.schema ? obj.schema+'.'+obj.name : obj.name;
const sqlTokens = /\b(select|from|where|order|by|asc|desc|limit|offset|and|or|null|is|true|false)\b/gi;

function treeNode(label,value) {
  if (value === null || typeof value !== 'object') {
    const leaf = document.createElement('div');
    leaf.textContent = label+': '+JSON.stringify(value);
    return leaf;
  }
  const node=document.createElement('details'), summary=document.createElement('summary');
  summary.textContent=label+(Array.isArray(value)?' ['+value.length+']':'');
  node.append(summary);
  node.addEventListener('toggle',()=>{
    if (!node.open || node.childElementCount>1) return;
    const group=document.createElement('div'), keys=Object.keys(value);
    group.className='source-children'; node.append(group);
    let index=0;
    function more() {
      const end=Math.min(index+50,keys.length);
      for (;index<end;index++) group.append(treeNode(keys[index],value[keys[index]]));
      if (index<keys.length) {
        const next=document.createElement('button'); next.type='button'; next.className='btn'; next.textContent='Show more fields';
        next.addEventListener('click',()=>{next.remove(); more();},{once:true}); group.append(next);
      }
    }
    more();
  });
  return node;
}

// Each mounted instance belongs to exactly one authorized workspace. Nothing persists in storage.
export function mountSources(root,{workspace,view,catalog:initialCatalog,selectedId,environment,api,onUnauthorized,onCatalog,onHistory}) {
  const manager = canManage(workspace.role);
  const workspacePath = '/team/api/workspaces/'+workspace.id;
  const isGit = view === 'deployments';
  const matchesView = item => github(item) === isGit && inEnvironment(item,environment);
  const life = new AbortController();
  let task,unlock,sequence = 0,timer,backoff = 1;
  let revalidating = false;
  let catalog = initialCatalog,source,objects = [],lastRead,filters;
  const find = selector => root.querySelector(selector);
  const read = (suffix,method='GET',body,signal=life.signal,background=false) => api(workspacePath+'/sources'+suffix,method,body,signal,background);
  const bySource = suffix => '/'+source.id+suffix;

  function stop() {
    sequence++;
    task?.abort();
    task = undefined;
    unlock?.();
    unlock = undefined;
    clearTimeout(timer);
  }
  function clearResults() {
    lastRead = undefined;
    find('[data-results]')?.replaceChildren();
  }
  function message(text,error = false) {
    const node = find('[data-source-status]');
    if (node) { node.textContent = text; node.classList.toggle('team-error',error); }
  }
  function clearDetail() {
    stop();
    objects = [];
    clearResults();
    find('[data-editor]')?.replaceChildren();
    message('');
  }
  function render() {
    const list = catalog.sources.filter(matchesView);
    source = list.find(s => s.id === selectedId);
    const panel = source ? '<div class="source-toolbar"><strong>'+esc(source.label)+'</strong><span>'+names[source.provider]+' · '+
      esc(source.environment)+'</span><span>Last successful check <time data-source-check datetime="'+esc(source.checkedAt)+'">'+esc(date(source.checkedAt))+
      '</time></span><a class="text-link" href="#/sources/'+esc(workspace.id)+'/'+esc(source.id)+'">Link to source</a></div>' +
      (!source.available ? '<p class="team-warning">Registration removed or changed. An admin must re-enroll this source.</p>' : '') +
      (source.accessError ? '<p class="team-warning" data-source-warning>'+esc(source.accessError)+'</p>' :
        snapshotStatus(source)==='Stale snapshot' ? '<p class="team-warning" data-source-warning>Stale source check · Over 15 minutes old.</p>' : '') +
      '<div class="team-actions">'+(source.canRead && source.available ? command('open',isGit?'Open workflow history':'Browse database') : '') +
      (manager ? command('access','Source access') + (source.available ? command('rotate',isGit?'Revalidate installation':'Replace password') : '') +
        command('remove','Disconnect source') : '')+'</div>'+
      (!source.canRead && manager ? '<p>Management access does not include reading data. Assign read access under Source access.</p>' : '') : '';
    root.innerHTML = '<h2>'+(isGit?'GitHub Actions history':'Read-only databases')+'</h2>'+
      '<div class="team-controls">'+(list.length ? '<label class="team-control">Connection<select data-picker>'+
        option('','Choose a connection',!source)+list.map(s=>option(s.id,s.label+' · '+s.environment+' · '+names[s.provider],s.id===source?.id)).join('')+
        '</select></label>' : '<p>'+(manager?(catalog.targets.some(matchesView)?'No sources enrolled.':'Not connected.'):'No sources shared with you.')+'</p>')+
      (manager ? command('enroll','Enroll source') : '')+'</div>'+panel+
      '<p data-source-status class="team-feedback" role="status"></p><div data-editor></div><div data-results></div>';
  }
  async function load() {
    clearDetail();
    const serial = sequence;
    root.innerHTML='<p role="status">Loading authorized sources…</p>';
    try {
      const next = await read('');
      if (serial !== sequence) return;
      catalog = next;
      onCatalog(next);
      const selected = catalog.sources.find(s=>s.id===selectedId);
      if (!selected?.canRead || !selected.available) filters = undefined;
      render();
    } catch (error) {
      if (serial !== sequence) return;
      if (error.status === 401) return onUnauthorized();
      root.innerHTML='<p role="alert">Sources unavailable: '+esc(error.message)+'</p>'+command('reload','Retry source list');
    }
  }
  async function revalidate() {
    if (!source || task || revalidating || document.hidden || !navigator.onLine) return;
    revalidating = true;
    const serial = sequence;
    try {
      const next = await read('','GET',undefined,life.signal,true);
      if (serial !== sequence) return;
      onCatalog(next);
      const current = next.sources.find(item=>item.id===source.id);
      if (current && current.revision===source.revision && current.available===source.available &&
          current.canRead===source.canRead && current.canQuery===source.canQuery) return;
      clearDetail();
      catalog = next;
      render();
      message('Source access changed. Review the available sources and permissions.',true);
    } catch (error) {
      if (serial !== sequence) return;
      if (error.status === 401) return onUnauthorized();
      if (error.status === 403 || error.status === 404) await load();
    } finally { revalidating = false; }
  }
  async function work(label,run,done,{retainEditor = false} = {}) {
    stop();
    const serial = sequence;
    task = new AbortController();
    const signal = AbortSignal.any([task.signal,life.signal]);
    clearResults();
    const controls = [...root.querySelectorAll('button:enabled,select:enabled,input:enabled,textarea:enabled')]
      .filter(el=>el.dataset.sourceAction!=='cancel');
    for (const control of controls) control.disabled=true;
    unlock=()=>{ for (const control of controls) control.disabled=false; };
    message(label+'…');
    const start = performance.now();
    try {
      const result = await run(signal);
      if (serial !== sequence) return;
      backoff = 1;
      const checked = find('[data-source-check]');
      if (checked && result.correlationId && result.checkedAt) {
        checked.dateTime = result.checkedAt;
        checked.textContent = date(result.checkedAt);
        source.checkedAt = result.checkedAt;
        find('[data-source-warning]')?.remove();
      }
      message(label+' completed in '+Math.round(performance.now()-start)+' ms.');
      await done(result);
    } catch (error) {
      if (serial !== sequence) return;
      if (error.status === 401) return onUnauthorized();
      if (error.status === 403 || error.status === 404 || error.status === 409) {
        await load();
        if (life.signal.aborted) return;
      }
      backoff = Math.min(8,backoff*2);
      message(label+' failed: '+error.message,true);
    } finally {
      if (serial === sequence) {
        task=undefined;
        unlock?.(); unlock=undefined;
        if (retainEditor) schedule();
      }
    }
  }
  function schedule() {
    clearTimeout(timer);
    if (life.signal.aborted || document.hidden || !find('[data-auto]')?.checked) return;
    timer = setTimeout(()=>{ if (!document.hidden && !task) void (github(source) ? history(1) : query('browse',1)); },30000*backoff);
  }
  const autoControl = '<label><input type="checkbox" data-auto> Refresh this view every 30 s when visible</label>';
  function enrollForm(rotate) {
    clearDetail();
    const targets = catalog.targets.filter(t=> matchesView(t) && !catalog.sources.some(s=>s.targetId===t.id));
    if (!rotate && !targets.length) {
      if (!isGit) {
        guidedForm();
        if (catalog.sources.some(matchesView)) message('Existing connections are available in the database picker.');
        else if (catalog.targets.some(t => !github(t) && !matchesView(t))) message('Other registered targets are available using the All environments filter.');
      } else message('No unused GitHub targets are registered for this workspace and environment.');
      return;
    }
    const db = !isGit;
    find('[data-editor]').innerHTML = '<form class="team-form" data-enroll="'+(rotate?'rotate':'create')+'"><h4>'+
      (rotate?'Revalidate source':'Enroll a registered target')+'</h4>'+
      (!rotate ? '<label class="team-control">Registered target<select name="targetId">'+targets.map(t=>option(t.id,t.label+' · '+t.environment+' · '+names[t.provider])).join('')+'</select></label>' : '')+
      (db ? '<label class="team-control">Read-only database password<input type="password" maxlength="1024" name="password" autocomplete="new-password" required></label>' :
        '<p>The server verifies the registered GitHub App installation and selected repository. No personal token is needed.</p>')+
      '<div class="team-actions">'+(!rotate ? '<button class="btn" type="submit" value="test">Test connection</button>' : '')+
      '<button class="btn primary" type="submit" value="save">Verify and save</button></div></form>';
    if (!rotate && db) find('[data-editor]').insertAdjacentHTML('beforeend',command('guided','Set up a new database'));
  }
  function guidedForm(provider = 'postgresql',previous = {}) {
    clearDetail();
    const pg = provider === 'postgresql';
    const environments = Object.entries(environmentNames).filter(([id])=>id!=='all').map(([id,label])=>
      option(id,label,id===(previous.environment || (environment==='all'?'staging':environment))));
    find('[data-editor]').innerHTML = '<form class="team-form" data-guided-source><h4>Set up a read-only database</h4>'+
      '<label class="team-control">Provider<select name="provider">'+option('postgresql','DigitalOcean PostgreSQL',pg)+
      option('mongodb','MongoDB Atlas',!pg)+'</select></label>'+
      '<label class="team-control">Label<input name="label" value="'+esc(previous.label ?? '')+'" maxlength="100" required></label>'+
      '<label class="team-control">Environment<select name="environment">'+environments.join('')+'</select></label>'+
      '<label class="team-control">'+(pg?'Public database hostname':'Atlas hostname or SRV URI without credentials')+
      '<input name="host" maxlength="2048" required></label>'+
      (pg ? '<label class="team-control">Port<input name="port" type="number" min="1" max="65535" value="25060" required></label>'+
        '<label class="team-control">DigitalOcean CA certificate<textarea name="ca" rows="3" maxlength="16384" placeholder="Paste the PEM from your cluster connection details"></textarea></label>' : '')+
      '<label class="team-control">Database name<input name="database" maxlength="63" required></label>'+
      '<label class="team-control">Read-only username<input name="username" maxlength="128" required></label>'+
      '<label class="team-control">Read-only password<input name="password" type="password" maxlength="1024" autocomplete="new-password" required></label>'+
      '<label class="team-control">'+(pg?'Approved tables and columns':'Approved collections and fields')+
      '<textarea name="approved" rows="4" maxlength="20000" aria-describedby="guided-object-format" required></textarea></label>'+
      '<p id="guided-object-format">One entry per line in the form <code>'+(pg?'public.orders = id, status':'orders = _id, status')+
      '</code>.</p><div class="team-actions"><button class="btn" type="submit" value="test">Test connection</button>'+
      '<button class="btn primary" type="submit" value="save">Verify and save</button></div></form>';
  }
  function checkAccess() {
    clearDetail();
    return work('Read access grants',s=>Promise.all([
      read(bySource('/access'),'GET',undefined,s),api(workspacePath+'/members','GET',undefined,s)
    ]),([{grants},{members}])=>{
      find('[data-editor]').innerHTML='<h4>Source access</h4><p>Read permits metadata or workflow history. Query also permits database rows.</p>'+
        members.filter(m=>['owner','admin','operator','viewer'].includes(m.role)).map(m=>{
          const current = grants.find(g=>g.userId===m.id)?.level ?? 'none';
          return '<form data-grant="'+esc(m.id)+'" class="team-controls"><label class="team-control">'+esc(m.email||m.id)+' · '+esc(m.role)+
            '<select name="level">'+(github(source)?['none','read']:['none','read','query']).map(v=>option(v,v,current===v)).join('')+'</select></label>'+
            '<button type="submit" class="btn">Save access</button></form>';
        }).join('');
    });
  }
  function editor() {
    find('[data-editor]').innerHTML='<div class="source-toolbar"><label class="team-control">Approved object<select data-object>'+
      objects.map((o,i)=>option(i,qualified(o),i===0)).join('')+'</select></label></div><div data-object-view></div>';
    objectView();
  }
  function highlight() {
    const sql = find('[name=sql]');
    const preview = find('[data-highlight]');
    if (!sql || !preview) return;
    preview.innerHTML = sql.value.split(sqlTokens).map((part,i)=>i%2?'<b>'+esc(part)+'</b>':esc(part)).join('')+'\n';
    preview.scrollTop=sql.scrollTop; preview.scrollLeft=sql.scrollLeft;
  }
  function objectView() {
    stop(); clearResults();
    const obj = objects[Number(find('[data-object]').value)];
    if (!obj) { find('[data-object-view]').textContent='No readable objects returned.'; return; }
    const pg = source.provider==='postgresql';
    find('[data-object-view]').innerHTML='<details><summary>Columns, indexes and constraints</summary>'+block(obj)+'</details>'+
      (source.canQuery ? '<form data-query class="team-form">'+(pg ?
        '<label class="team-control">SQL · one read statement<span class="source-sql"><pre aria-hidden="true" data-highlight></pre>'+
        '<textarea aria-label="SQL query" spellcheck="false" name="sql" maxlength="4096">'+esc('SELECT * FROM "'+obj.schema+'"."'+obj.name+'"')+'</textarea></span></label>' :
        ['filter','projection','sort'].map(k=>'<label class="team-control">'+k+' (JSON object)<textarea name="'+k+'" maxlength="6000">{}</textarea></label>').join(''))+
        '<label class="team-control">Page size<input type="number" name="pageSize" min="1" max="'+Math.min(100,catalog.limits.rows)+'" value="'+Math.min(50,catalog.limits.rows)+'"></label>'+
        '<div class="team-actions">'+command('browse','Browse rows')+'<button type="submit" class="btn primary">'+(pg?'Run selection or statement':'Run find')+'</button>'+
        command('cancel','Cancel read')+'</div>'+autoControl+'</form>' : '<p>Metadata access only. Ask an admin for a query grant to read rows.</p>');
    highlight();
  }
  function query(mode,page,previous) {
    let input;
    try {
      const form = find('[data-query]');
      if (!form || !form.reportValidity()) return;
      input = previous ? {...previous,page} : {object:qualified(objects[Number(find('[data-object]').value)]),page,pageSize:Number(form.elements.pageSize.value)};
      if (!previous && mode==='query') {
        if (source.provider==='postgresql') {
          const sql = form.elements.sql;
          input.sql = sql.value.slice(sql.selectionStart,sql.selectionEnd).trim() || sql.value;
        } else for (const k of ['filter','projection','sort']) input[k]=JSON.parse(form.elements[k].value);
      }
      if (mode!=='browse') find('[data-auto]').checked=false;
    } catch { clearResults(); message('Filter, projection and sort must contain valid JSON.',true); return; }
    return work('Read '+input.object,s=>read(bySource('/query'),'POST',input,s),result=>{
      lastRead={mode,input,result,page,tree:false};
      showRows();
    },{retainEditor:mode==='browse'});
  }
  function paging(page,more) {
    return '<div class="team-actions">'+command('prev','Previous',page<=1)+'<span>Page '+esc(page)+'</span>'+command('next','Next',!more)+'</div>';
  }
  function showRows() {
    const {result:r,tree,page,input,mode} = lastRead;
    const missing=(i,j)=>r.missing?.[i]?.includes(j);
    const content = tree ? '<div data-tree></div>' :
      table(r.columns,r.rows.map((row,i)=>row.map((v,j)=>missing(i,j)?'(absent)':display(v))));
    const next = source.provider==='mongodb' ? r.nextPage != null :
      mode==='browse' && r.hasMore && r.truncated!=='bytes' && page*input.pageSize<=10000;
    find('[data-results]').innerHTML='<h4>Results</h4><p class="team-source">'+names[source.provider]+' · '+esc(date(r.checkedAt))+
      ' · '+esc(r.elapsedMs)+' ms · '+r.rows.length+' rows'+(r.truncated?' · Limited by '+esc(r.truncated):'')+'</p>'+
      (source.provider==='mongodb'?command('tree',tree?'Table view':'Document tree view'):'')+
      (r.rows.length ? content : r.truncated==='bytes' ? '<p>No complete row fits the byte limit. Narrow the projection.</p>' : '<p>No rows returned.</p>')+paging(page,next);
    if (tree && r.rows.length) {
      const nodes=r.rows.map((row,i)=>treeNode('Document '+(i+1),
        Object.fromEntries(r.columns.flatMap((k,j)=>missing(i,j)?[]:[[k,row[j]]]))));
      find('[data-tree]').append(...nodes);
    }
  }
  function historyForm() {
    find('[data-editor]').innerHTML='<form class="team-controls" data-history>'+
      [['repository','Repository'],['workflow','Workflow ID'],['ref','Branch or tag'],['status','Status / conclusion'],['from','From date'],['to','To date']].map(([key,title])=>
        '<label class="team-control">'+title+'<input name="'+key+'" value="'+esc(filters?.[key])+'" type="'+(['from','to'].includes(key)?'date':'text')+'" maxlength="150"></label>').join('')+
      '<button type="submit" class="btn">Refresh history</button>'+command('cancel','Cancel read')+autoControl+'</form>';
  }
  function history(page) {
    const input=Object.fromEntries([...new FormData(find('[data-history]'))].filter(([,v])=>v!==''));
    filters = input;
    return work('Read workflow history',s=>read(bySource('/history'),'POST',{...input,page},s),r=>{
      if (page === 1) onHistory(source,r);
      lastRead={mode:'history',result:r,page};
      find('[data-results]').innerHTML='<h4>Workflow runs</h4><p class="team-source">'+esc(source.label)+' · GitHub · '+esc(date(r.checkedAt))+'</p>'+
        '<p class="team-source">Runtime deployment evidence · Unavailable</p>'+
        (r.runs.length ? r.runs.map(run=>{
          const link = run.url?.startsWith('https://github.com/') ? '<a href="'+esc(run.url)+'" rel="noreferrer">View on GitHub</a>' : '';
          return '<article class="panel source-run"><h4>'+esc(run.workflow)+' · '+esc(run.status)+(run.conclusion?' / '+esc(run.conclusion):'')+'</h4>'+
            '<p>'+esc(run.repository)+' · '+esc(run.ref)+' · <code>'+esc(run.sha)+'</code></p><p>'+esc(run.event)+' · '+esc(run.actor)+' · '+
            esc(date(run.startedAt))+' → '+esc(date(run.updatedAt))+'</p><p>Application: '+esc(run.application??'Unmapped')+' · Environment: '+esc(run.environment??'Unknown')+'</p>'+
            (run.attempt ? '<form class="team-controls" data-jobs="'+esc(run.id)+'"><label class="team-control">Run '+esc(run.id)+' · attempt<input type="number" name="attempt" '+
              'min="1" max="'+esc(run.attempt)+'" value="'+esc(run.attempt)+'" required></label><button class="btn" type="submit">Inspect jobs</button>'+link+'</form>' :
              '<p>Run '+esc(run.id)+' · Attempt unknown</p>'+link)+'</article>';
        }).join('') : '<p>No runs match these filters.</p>')+(r.truncated && !r.hasMore ? '<p>'+esc(r.truncated)+'</p>' : '')+paging(page,r.hasMore);
    },{retainEditor:true});
  }
  function jobs(runId,attempt,page) {
    find('[data-auto]').checked=false;
    return work('Read jobs',s=>read(bySource('/jobs'),'POST',{runId,attempt,page},s),r=>{
      lastRead={mode:'jobs',runId,attempt,page};
      find('[data-results]').innerHTML='<h4>Run '+esc(runId)+' · attempt '+esc(attempt)+'</h4>'+
        '<p>'+esc(r.run.status)+' · '+esc(r.run.conclusion??'In progress')+' · '+esc(r.run.sha)+'</p>'+
        (r.jobs.length ? table(['Job','Status','Conclusion','Started','Finished'],r.jobs.map(j=>[j.name,j.status,j.conclusion,date(j.startedAt),date(j.completedAt)])) : '<p>No jobs returned.</p>')+
        paging(page,r.hasMore)+command('back','Back to runs');
    });
  }
  root.addEventListener('change',e=>{
    if (e.target.matches('[data-picker]')) { clearDetail(); filters = undefined; selectedId=e.target.value; render(); find('[data-picker]')?.focus(); }
    else if (e.target.matches('[data-guided-source] [name=provider]')) {
      const {label,environment} = Object.fromEntries(new FormData(e.target.form));
      guidedForm(e.target.value,{label,environment});
      find('[name=provider]').focus();
    }
    else if (e.target.matches('[data-object]')) objectView();
    else if (e.target.matches('[data-auto]')) schedule();
  });
  root.addEventListener('input',e=>{ if (e.target.matches('[name=sql]')) highlight(); });
  root.addEventListener('scroll',e=>{ if (e.target.matches?.('[name=sql]')) highlight(); },true);
  root.addEventListener('click',async e=>{
    const key=e.target.closest('[data-source-action]')?.dataset.sourceAction;
    if (key==='reload') return load();
    if (key==='cancel') { stop(); clearResults(); find('[data-auto]').checked=false; message('Read canceled locally. Server work ends on disconnect or at its deadline.'); }
    if (key==='enroll' || key==='rotate') enrollForm(key==='rotate');
    if (key==='guided') guidedForm();
    if (key==='access') await checkAccess();
    if (key==='remove' && confirm('Disconnect this source and remove its member grants?')) {
      await work('Disconnect',s=>read(bySource(''),'DELETE',undefined,s),()=>load());
    }
    if (key==='open') {
      clearDetail();
      if (github(source)) { historyForm(); await history(1); }
      else await work('Read metadata',s=>read(bySource('/metadata'),'POST',{},s),r=>{ objects=r.objects; editor(); message('Metadata checked '+date(r.checkedAt)+'.'); });
    }
    if (key==='browse') await query('browse',1);
    if (key==='prev'||key==='next') {
      const {mode,page,input,runId,attempt}=lastRead;
      const n=page+(key==='next'?1:-1);
      if (mode==='history') await history(n);
      else if (mode==='jobs') await jobs(runId,attempt,n);
      else await query(mode,n,input);
    }
    if (key==='back') await history(1);
    if (key==='tree') { lastRead.tree=!lastRead.tree; showRows(); }
  });
  root.addEventListener('submit',async e=>{
    e.preventDefault();
    const form=e.target;
    if (form.matches('[data-query]')) return query('query',1);
    if (form.matches('[data-history]')) return history(1);
    const data=Object.fromEntries(new FormData(form));
    if (form.matches('[data-jobs]')) return jobs(Number(form.dataset.jobs),Number(data.attempt),1);
    if (form.matches('[data-grant]')) return work('Save access',s=>read(bySource('/access/'+form.dataset.grant),'PUT',data,s),()=>load());
    if (form.matches('[data-guided-source]')) {
      const {approved,password,port,ca,...target} = data;
      const pg = target.provider === 'postgresql';
      target.objects = [];
      for (const line of approved.split('\n').map(line=>line.trim()).filter(Boolean)) {
        const [object,fieldList,...extra] = line.split('=');
        const parts = object.trim().split('.');
        if (!fieldList || extra.length || parts.length !== (pg ? 2 : 1)) {
          message('Use one approved object per line with comma-separated fields.',true);
          return;
        }
        target.objects.push({name:parts.at(-1),...(pg ? {schema:parts[0]} : {}),fields:fieldList.split(',').map(field=>field.trim())});
      }
      if (pg) Object.assign(target,{port:Number(port),ca});
      const test = e.submitter?.value === 'test';
      form.elements.password.value='';
      await work('Verify source',s=>read(test?'/setup/test':'/setup','POST',{target,password},s),
        test ? ()=>message('Connection verified. Re-enter the password to save.') :
          async r=>{ selectedId=r.id; await load(); message('Source saved. Assign database access under Source access.'); });
      return;
    }
    if (!form.matches('[data-enroll]')) return;
    const rotate=form.dataset.enroll==='rotate', test=e.submitter?.value==='test';
    if (form.elements.password) form.elements.password.value='';
    await work('Verify source',s=>read(test?'/test':rotate?bySource(''):'',rotate?'PUT':'POST',data,s),
      test ? ()=>message('Connection verified. Re-enter the password if required, then verify and save.') : async r=>{ selectedId=r.id; await load(); });
  });
  document.addEventListener('visibilitychange',()=>{ schedule(); void revalidate(); },{signal:life.signal});
  const permissionsTimer = setInterval(()=>void revalidate(),45000);
  render();
  return () => { clearInterval(permissionsTimer); stop(); life.abort(); root.replaceChildren(); };
}
