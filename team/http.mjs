import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { listDroplets as providerInventory } from '../server/digitalocean.mjs';
import { connectionActions } from './connections.mjs';
import { awsSetupExternalId } from './guided-connections.mjs';
import { sourceActions } from './sources.mjs';
import { memberActions, verifiedEmail } from './members.mjs';
import { TeamError } from './errors.mjs';
import { consoleHash, inEnvironment } from '../public/team-routes.js';
import { environmentNames } from '../public/console-ui.js';
import { monitoringActions } from './monitoring.mjs';

import { operationActions } from './operations.mjs';
import { managedDatabaseActions } from './managed-databases.mjs';

const uuid = '[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}';
const routePattern = new RegExp('^/team/api/workspaces/(' + uuid + ')(/.*)$');
const connectionPattern = new RegExp('^/connections/(' + uuid + ')(?:/(refresh|access|server-access)(?:/(' + uuid + '))?)?$');
const memberPattern = new RegExp('^/members/(' + uuid + ')$');
const sourcePattern = new RegExp('^/sources/(' + uuid + ')(?:/(metadata|query|history|jobs|access)(?:/(' + uuid + '))?)?$');
const alertPattern = new RegExp('^/alerts/(' + uuid + ')(?:/(acknowledge|assigned|noted|resolved))?$');
const managedDatabasePattern = /^\/managed-databases(?:\/([a-z][a-z0-9-]{0,63}))?$/;
const rulePattern = /^\/monitoring\/rules\/([a-z][a-z0-9-]{0,63})$/;
const hash = token => createHash('sha256').update(token).digest('hex');
const newToken = () => randomBytes(32).toString('base64url');
const securityHeaders = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; object-src 'none'"
};
const assets = {
  '/': ['team.html','text/html; charset=utf-8'],
  '/preview': ['index.html','text/html; charset=utf-8'],
  '/styles.css': ['styles.css','text/css; charset=utf-8'],
  '/team.css': ['team.css','text/css; charset=utf-8'],
  '/team.js': ['team.js','text/javascript; charset=utf-8'],
  '/team-console.js': ['team-console.js','text/javascript; charset=utf-8'],
  '/console-ui.js': ['console-ui.js','text/javascript; charset=utf-8'],
  '/team-routes.js': ['team-routes.js','text/javascript; charset=utf-8'],
  '/team-inventory.js': ['team-inventory.js','text/javascript; charset=utf-8'],
  '/team-monitoring.js': ['team-monitoring.js','text/javascript; charset=utf-8'],
  '/team-managed-databases.js': ['team-managed-databases.js','text/javascript; charset=utf-8'],
  '/team-sources.js': ['team-sources.js','text/javascript; charset=utf-8'],
  '/app.js': ['app.js','text/javascript; charset=utf-8'],
  '/connected.js': ['connected.js','text/javascript; charset=utf-8'],
  '/demo.js': ['demo.js','text/javascript; charset=utf-8'],
  '/icons.js': ['icons.js','text/javascript; charset=utf-8'],
  '/rehearsal.js': ['rehearsal.js','text/javascript; charset=utf-8'],
  '/manifest.webmanifest': ['manifest.webmanifest','application/manifest+json'],
  '/sw.js': ['team-service-worker.js','text/javascript; charset=utf-8'],
  '/icon.svg': ['icon.svg','image/svg+xml'],
  '/icon-192.png': ['icon-192.png','image/png'],
  '/icon-512.png': ['icon-512.png','image/png']
};
const json = (data, status = 200, headers = {}) => Response.json(data, { status, headers: { ...securityHeaders, ...headers } });
function redirect(path, cookies = []) {
  const headers = new Headers({ ...securityHeaders, 'Referrer-Policy':'no-referrer', Location:path });
  for (const cookie of cookies) headers.append('Set-Cookie',cookie);
  return new Response(null,{ status:303, headers });
}
function cookieValue(request, name) {
  const prefix = name + '=';
  return (request.headers.get('cookie') || '').split(';').map(s => s.trim()).find(s => s.startsWith(prefix))?.slice(prefix.length);
}
function tokenCookie(request, name) {
  const value = cookieValue(request,name);
  return /^[A-Za-z0-9_-]{43}$/.test(value || '') ? value : null;
}
async function readJson(request, maxBytes = 8192) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') || '')) {
    throw new TeamError(415,'Send JSON.');
  }
  const reader = request.body?.getReader();
  if (!reader) throw new TeamError(400,'Request body is required.');
  const parts = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) throw new TeamError(413,'Request body is too large.');
      parts.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  try {
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'));
    if (body && typeof body === 'object' && !Array.isArray(body)) return body;
  } catch { /* Return the same error for malformed JSON and unexpected types. */ }
  throw new TeamError(400,'A JSON object is required.');
}
function method(request, ...allowed) {
  if (!allowed.includes(request.method)) throw new TeamError(405,'This method is unavailable.');
}
export function createTeamHandler({ origin, secure = true, bootstrapSubject, store, oidc, vault, registry, controlDatabase, sourceAdapters, listDroplets = providerInventory, listEc2,
  managedDatabaseAdapters, onError = () => {} }) {
  const connection = connectionActions(store,vault,listDroplets,registry?.awsInventory,listEc2);
  const operations = operationActions(store,registry?.operationGrants);
  const members = memberActions(store);
  const sources = sourceActions(store,vault,registry,sourceAdapters,controlDatabase);
  const managedDatabases = managedDatabaseActions(store,registry,sources,managedDatabaseAdapters);
  const monitoring = monitoringActions(store,registry?.monitors);
  const sessionName = (secure ? '__Host-' : '') + 'opsdeck_session';
  const loginName = (secure ? '__Host-' : '') + 'opsdeck_login';
  const returnName = (secure ? '__Host-' : '') + 'opsdeck_return';
  const cookie = (name, value, max) => name + '=' + value + '; Path=/; HttpOnly; SameSite=Lax; Max-Age=' + max + (secure ? '; Secure' : '');

  async function authenticate(request) {
    const value = tokenCookie(request,sessionName);
    const background = request.method === 'GET' && request.headers.get('x-opsdeck-refresh') === '1';
    const user = value && await store.session(hash(value),!background);
    if (!user) throw new TeamError(401,'Sign in to continue.');
    return user;
  }
  function checkOrigin(request) {
    if (request.headers.get('origin') !== origin) throw new TeamError(403,'Open OpsDeck directly to make this change.');
  }
  async function auth(request, url) {
    if (url.pathname === '/auth/login') {
      method(request,'POST');
      checkOrigin(request);
      const target = request.body ? consoleHash((await readJson(request)).returnTo) : '';
      const attempt = newToken();
      const { location, ...checks } = await oidc.start();
      await store.saveLogin(hash(attempt),checks);
      const response = json({ location },200,{ 'Set-Cookie':cookie(loginName,attempt,600) });
      const destination = target ? attempt + '.' + Buffer.from(target).toString('base64url') : '';
      response.headers.append('Set-Cookie',cookie(returnName,destination,destination ? 600 : 0));
      return response;
    }
    if (url.pathname === '/auth/callback') {
      method(request,'GET');
      const attempt = tokenCookie(request,loginName);
      const expired = [cookie(loginName,'',0),cookie(returnName,'',0)];
      const value = cookieValue(request,returnName);
      const prefix = attempt + '.';
      const target = attempt && value?.startsWith(prefix) && value.length < 255 ?
        consoleHash(Buffer.from(value.slice(prefix.length),'base64url').toString('utf8')) : '';
      const checks = attempt && await store.takeLogin(hash(attempt));
      if (!checks) return redirect('/?signIn=expired'+target,expired);
      let identity;
      try { identity = await oidc.complete(url,checks); }
      catch { return redirect('/?signIn=failed'+target,expired); }
      const current = tokenCookie(request,sessionName);
      let user;
      try { user = await store.login({ ...identity, email:verifiedEmail(identity.email) },bootstrapSubject); }
      catch (error) {
        if (error instanceof TeamError && error.status === 403) return redirect('/?signIn=invite'+target,expired);
        throw error;
      }
      if (current) await store.clearSession(hash(current));
      const session = newToken();
      await store.saveSession(hash(session),user);
      return redirect('/'+target,[...expired,cookie(sessionName,session,28800)]);
    }
    if (url.pathname === '/auth/logout') {
      method(request,'POST');
      checkOrigin(request);
      const current = tokenCookie(request,sessionName);
      if (current) await store.clearSession(hash(current));
      return redirect('/',[cookie(sessionName,'',0)]);
    }
    throw new TeamError(404,'Resource not found.');
  }
  async function workspaceRequest(request, user, workspace, path, params) {
    const actor = user.id;
    const rule = path.match(rulePattern);
    if (rule || path === '/monitoring' || path === '/alerts' || path.startsWith('/alerts/')) {
      const environment = params.get('environment') ?? 'all';
      if (!Object.hasOwn(environmentNames,environment)) throw new TeamError(400,'Choose a valid environment.');
      if (rule) {
        method(request,'PUT');
        await monitoring.updateRule(actor,workspace,environment,rule[1],await readJson(request));
        return json({ok:true});
      }
      if (path === '/monitoring') {
        method(request,'GET');
        return json(await monitoring.summary(actor,workspace,environment));
      }
      if (path === '/alerts') {
        method(request,'GET');
        return json(await monitoring.list(actor,workspace,environment));
      }
      const match = path.match(alertPattern);
      if (!match) throw new TeamError(404,'Incident not found.');
      if (match[2]) {
        method(request,'POST');
        if (match[2]==='acknowledge') await monitoring.acknowledge(actor,workspace,environment,match[1]);
        else await monitoring.respond(actor,workspace,environment,match[1],match[2],match[2]==='noted'?await readJson(request):null);
        return json({ok:true});
      }
      method(request,'GET');
      const minutes = Number(params.get('minutes')??60);
      if (![15,60,240].includes(minutes)) throw new TeamError(400,'Choose an incident range of 15, 60 or 240 minutes.');
      return json(await monitoring.detail(actor,workspace,environment,match[1],minutes));
    }
    const managed = path.match(managedDatabasePattern);
    if (managed) {
      method(request,'GET');
      const environment = params.get('environment') ?? 'all';
      if (!Object.hasOwn(environmentNames,environment)) throw new TeamError(400,'Choose a valid environment.');
      const ctx = {actor,workspace,signal:request.signal,reauthenticate:() => authenticate(request)};
      return json(managed[1] ? await managedDatabases.detail(ctx,environment,managed[1]) :
        await managedDatabases.list(ctx,environment));
    }
    if (path === '/search') {
      method(request,'GET');
      const query = (params.get('q') ?? '').trim().toLowerCase();
      const environment = params.get('environment') ?? 'all';
      if (query.length < 2 || query.length > 80 || !Object.hasOwn(environmentNames,environment)) {
        throw new TeamError(400,'Search with 2–80 characters and a valid environment.');
      }
      const [connections,catalog,{databases}] = await Promise.all([
        connection.list(actor,workspace),sources.list({actor,workspace}),managedDatabases.list({actor,workspace},environment)
      ]);
      const hits = [];
      const add = (label,detail,href) => {
        if (hits.length < 20 && (String(label)+' '+detail).toLowerCase().includes(query)) hits.push({label,detail,href});
      };
      for (const item of catalog.sources.filter(source => inEnvironment(source,environment))) {
        add(item.label,item.provider+' · '+item.environment,'#/sources/'+workspace+'/'+item.id);
      }
      for (const item of databases) {
        add(item.label,(item.provider==='rds'?'AWS RDS':'DigitalOcean')+' managed database · '+item.environment,
          '#/databases/'+workspace+'/'+item.id);
      }
      for (const item of connections.filter(row => inEnvironment(row,environment))) {
        const href = '#/infrastructure/'+item.id;
        add(item.label,(item.provider === 'aws' ? 'AWS' : 'DigitalOcean')+' connection · '+item.environment,href);
        for (const server of item.resources) {
          add(server.name,(item.provider === 'aws' ? 'EC2 ' : 'Droplet ')+server.id+' · '+item.environment+' · '+item.label,href);
        }
      }
      return json({ hits });
    }
    if (path === '/sources' || path.startsWith('/sources/')) {
      const ctx = {actor,workspace,signal:request.signal,reauthenticate:() => authenticate(request)};
      if (path === '/sources') {
        method(request,'GET','POST');
        return request.method === 'GET' ? json(await sources.list(ctx)) : json(await sources.create(ctx,await readJson(request)),201);
      }
      if (path === '/sources/test') {
        method(request,'POST');
        return json(await sources.test(ctx,await readJson(request)));
      }
      if (path === '/sources/setup' || path === '/sources/setup/test') {
        method(request,'POST');
        const test = path.endsWith('/test');
        return json(await sources.setup(ctx,await readJson(request,65536),test),test ? 200 : 201);
      }
      const match = path.match(sourcePattern);
      if (!match) throw new TeamError(404,'Source route not found.');
      const [,id,action,member] = match;
      if (!action) {
        method(request,'PUT','DELETE');
        if (request.method === 'PUT') return json(await sources.rotate(ctx,id,await readJson(request)));
        await sources.remove(ctx,id);
      } else if (action === 'access') {
        if (!member) { method(request,'GET'); return json(await sources.access(ctx,id)); }
        method(request,'PUT','DELETE');
        await sources.grant(ctx,id,member,request.method === 'DELETE' ? 'none' : (await readJson(request)).level);
      } else {
        if (member) throw new TeamError(404,'Source route not found.');
        method(request,'POST');
        return json(await sources.read(ctx,id,action,await readJson(request)));
      }
      return json({ok:true});
    }
    if (path === '/operations') {
      method(request,'GET','POST');
      return request.method==='GET' ? json(await operations.list(actor,workspace)) :
        json(await operations.request(actor,workspace,await readJson(request)),201);
    }
    const review = path.match(new RegExp('^/operations/('+uuid+')/(approved|rejected)$'));
    if (review) {
      method(request,'POST');
      return json(await operations.review(actor,workspace,review[1],review[2]));
    }
    if (path === '/aws-registrations') {
      method(request,'GET');
      return json({registrations:await connection.awsOptions(actor,workspace),externalId:awsSetupExternalId(workspace)});
    }
    if (path === '/connections') {
      method(request,'GET','POST');
      return request.method === 'GET' ? json({ connections:await connection.list(actor,workspace) }) :
        json({ connection:await connection.create(actor,workspace,await readJson(request)) },201);
    }
    const resource = path.match(connectionPattern);
    if (resource) {
      const [, id, action, member] = resource;
      if (action === 'refresh' && !member) {
        method(request,'POST');
        return json({ connection:await connection.refresh(actor,workspace,id) });
      }
      if (action === 'server-access' && member) {
        method(request,'PUT');
        const {serverIds} = await readJson(request,65536);
        if (!Array.isArray(serverIds)) throw new TeamError(400,'Select servers for this viewer.');
        await connection.grant(actor,workspace,id,member,true,serverIds);
        return json({ok:true});
      }
      if (action === 'access') {
        if (!member) {
          method(request,'GET');
          return json(await connection.access(actor,workspace,id));
        }
        method(request,'PUT','DELETE');
        await connection.grant(actor,workspace,id,member,request.method === 'PUT');
        return json({ ok:true });
      }
      if (action) throw new TeamError(404,'Resource not found.');
      method(request,'PUT','DELETE');
      if (request.method === 'PUT') return json({ connection:await connection.rotate(actor,workspace,id,await readJson(request)) });
      await connection.remove(actor,workspace,id);
      return json({ ok:true });
    }
    if (path === '/members') {
      method(request,'GET');
      return json({ members:await members.list(actor,workspace) });
    }
    if (path === '/invitations') {
      method(request,'GET','PUT','DELETE');
      if (request.method === 'GET') return json({ invitations:await members.invitations(actor,workspace) });
      const input = await readJson(request);
      if (request.method === 'PUT') await members.invite(actor,workspace,input);
      else await members.cancelInvite(actor,workspace,input);
      return json({ ok:true });
    }
    const person = path.match(memberPattern);
    if (person) {
      method(request,'PATCH','DELETE');
      const next = request.method === 'PATCH' ? (await readJson(request)).role : null;
      if (request.method === 'PATCH' && typeof next !== 'string') throw new TeamError(400,'Choose a valid role.');
      await members.change(actor,workspace,person[1],next);
      sources.cancelMember(workspace,person[1]);
      return json({ ok:true });
    }
    if (path === '/audit') {
      method(request,'GET');
      return json({ events:await members.events(actor,workspace) });
    }
    throw new TeamError(404,'Resource not found.');
  }
  return async request => {
    try {
      const url = new URL(request.url);
      if (url.pathname === '/healthz') {
        method(request,'GET');
        const ready = await store.ready().catch(() => false);
        return json({ status:ready ? 'ready' : 'unavailable' },ready ? 200 : 503);
      }
      if (url.pathname.startsWith('/auth/')) return await auth(request,url);
      if (url.pathname === '/demo' || url.pathname === '/demo/' || url.pathname === '/preview/') {
        method(request,'GET','HEAD');
        return redirect(url.pathname === '/preview/' ? '/preview' : '/');
      }
      if (url.pathname.startsWith('/team/api/')) {
        if (request.method !== 'GET') checkOrigin(request);
        const user = await authenticate(request);
        if (url.pathname === '/team/api/me') {
          method(request,'GET');
          return json({ user, workspaces:await store.workspaces(user.id) });
        }
        const match = url.pathname.match(routePattern);
        if (!match) throw new TeamError(404,'Resource not found.');
        return await workspaceRequest(request,user,match[1],match[2],url.searchParams);
      }
      if (!Object.hasOwn(assets,url.pathname)) throw new TeamError(404,'Resource not found.');
      method(request,'GET','HEAD');
      const [file, type] = assets[url.pathname];
      const body = request.method === 'HEAD' ? null : await readFile(new URL('../public/' + file,import.meta.url));
      return new Response(body,{ headers:{ ...securityHeaders,'Content-Type':type } });
    } catch (error) {
      if (error instanceof TeamError) return json({ error:error.message }, error.status);
      if (error?.code === '23505') return json({ error:'A connection with that label already exists.' },409);
      onError();
      return json({ error:'The server could not complete the request.' },500);
    }
  };
}
