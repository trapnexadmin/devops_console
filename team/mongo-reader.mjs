import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import { BSON, MongoClient } from 'mongodb';
import { TeamError } from './errors.mjs';
import { pilotLimits } from './target-registry.mjs';
import { atlasMembers, guidedAtlasLookup } from './guided-connections.mjs';

const record = value => value !== null && typeof value === 'object' &&
  [null,Object.prototype].includes(Object.getPrototypeOf(value));
const identifier = value => typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(value) &&
  !['__proto__','prototype','constructor'].includes(value);
const integer = (value,min,max) => Number.isSafeInteger(value) && value >= min && value <= max;
const bytes = value => Buffer.byteLength(JSON.stringify(value));
const fail = (status,message) => { throw new TeamError(status,message); };
const invalid = () => fail(400,'Use a bounded structured MongoDB find on approved fields.');
const tooLarge = () => fail(413,'MongoDB output exceeds the byte limit. Narrow the projection or collection scope.');
const policyError = () => fail(424,'MongoDB requires a verified read-only identity scoped to the enrolled database.');
const ownKeys = (value,keys) => record(value) && Object.keys(value).every(key => keys.includes(key));
const noRoom = Symbol('byte limit');
// Team adds elapsedMs, checkedAt and a UUID correlationId to the adapter's JSON object.
const envelopeBytes = bytes({elapsedMs:30000,checkedAt:'0000-01-01T00:00:00.000Z',correlationId:'0'.repeat(36)})-1;

function settings(limits = {}) {
  if (!ownKeys(limits,Object.keys(pilotLimits))) fail(400,'Invalid MongoDB read limits.');
  const result = {...pilotLimits,...limits};
  for (const [key,max] of Object.entries(pilotLimits)) {
    if (!integer(result[key],1,max)) fail(400,'MongoDB read limits must be positive integers within the pilot ceilings.');
  }
  return result;
}

function endpoint(target,password) {
  const host = target?.host;
  const ip = typeof host === 'string' && !host.includes('%') && isIP(host);
  const dns = typeof host === 'string' && host.length <= 253 &&
    host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)) &&
    URL.parse('http://'+host)?.hostname === host.toLowerCase();
  if (target?.provider !== 'mongodb' || (!ip && !dns) || !integer(target.port,1,65535) ||
      !identifier(target.database) || !identifier(target.authSource ?? target.database) ||
      typeof target.username !== 'string' || !target.username.trim() || target.username.length > 128 ||
      /[\x00-\x1f\x7f]/.test(target.username) ||
      !Array.isArray(target.objects) || !integer(target.objects.length,1,64) ||
      target.objects.some(o => !identifier(o?.name) || !Array.isArray(o.fields) || !integer(o.fields.length,1,64) ||
        !o.fields.every(identifier) || new Set(o.fields).size !== o.fields.length) ||
      new Set(target.objects.map(o => o.name)).size !== target.objects.length) {
    fail(424,'The MongoDB target registration is invalid.');
  }
  if (target.ca !== undefined && (typeof target.ca !== 'string' || Buffer.byteLength(target.ca) > 131072 ||
      !target.ca.includes('-----BEGIN CERTIFICATE-----') || target.ca.includes('PRIVATE KEY-----'))) {
    fail(424,'The registered MongoDB TLS trust configuration is invalid.');
  }
  if (typeof password !== 'string' || !password || password.includes('\0') || Buffer.byteLength(password) > 1024) {
    fail(400,'Supply the password for the enrolled MongoDB read-only identity.');
  }
  return `mongodb://${ip === 6 ? '['+host+']' : host}:${target.port}/`;
}

function inspectInput(input) {
  let nodes = 0, text = 0;
  function walk(value,depth) {
    if (++nodes > 256 || depth > 10) fail(413,'MongoDB input exceeds the structure limit.');
    if (typeof value === 'string') text += Buffer.byteLength(value);
    else if (Array.isArray(value)) {
      if (value.length > 64) fail(413,'MongoDB input contains too many array entries.');
      for (const item of value) walk(item,depth+1);
    } else if (record(value)) {
      const keys = Object.keys(value);
      if (keys.length > 64) fail(413,'MongoDB input contains too many fields.');
      for (const key of keys) {
        text += Buffer.byteLength(key);
        walk(value[key],depth+1);
      }
    } else if (value !== null && typeof value !== 'boolean' &&
        !(Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)))) invalid();
    if (text > 8192) fail(413,'MongoDB input exceeds the byte limit.');
  }
  if (!record(input)) invalid();
  walk(input,0);
  if (bytes(input) > 8192) fail(413,'MongoDB input exceeds the byte limit.');
}

const comparisons = new Set(['$eq','$ne','$gt','$gte','$lt','$lte']);
const typedKeys = new Set(['$oid','$date','$numberInt','$numberLong','$numberDecimal','$numberDouble']);
function literal(value) {
  if (value === null || ['string','boolean','number'].includes(typeof value)) return value;
  if (!record(value) || Object.keys(value).length !== 1) invalid();
  const [[type,v]] = Object.entries(value);
  try {
    if (type === '$oid' && typeof v === 'string' && /^[a-f\d]{24}$/i.test(v)) return new BSON.ObjectId(v);
    if (type === '$date') {
      let date;
      if (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(v)) date = new Date(v);
      if (record(v) && Object.keys(v).length === 1 && typeof v.$numberLong === 'string' && /^-?\d{1,16}$/.test(v.$numberLong)) {
        date = new Date(Number(v.$numberLong));
      }
      if (date && Number.isFinite(date.getTime())) return date;
    }
    if (typeof v === 'string' && /^-?(?:0|[1-9]\d{0,18})$/.test(v)) {
      if (type === '$numberInt' && integer(Number(v),-2147483648,2147483647)) return new BSON.Int32(Number(v));
      if (type === '$numberLong' && BigInt.asIntN(64,BigInt(v)) === BigInt(v)) return BSON.Long.fromString(v);
    }
    if (type === '$numberDecimal' && typeof v === 'string' && v.length <= 64) return BSON.Decimal128.fromString(v);
    if (type === '$numberDouble' && typeof v === 'string' && v.length <= 64 &&
        /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(v) && Number.isFinite(Number(v))) return new BSON.Double(Number(v));
  } catch { /* Invalid typed values use the same value-free diagnostic. */ }
  invalid();
}

function findFilter(filter,allowed) {
  if (!record(filter)) invalid();
  const out = Object.create(null);
  for (const [key,value] of Object.entries(filter)) {
    if (key === '$and' || key === '$or') {
      if (!Array.isArray(value) || !value.length || value.length > 32) invalid();
      out[key] = value.map(child => findFilter(child,allowed));
      continue;
    }
    if (!allowed.has(key)) invalid();
    if (!record(value) || Object.keys(value).some(k => typedKeys.has(k))) { out[key] = literal(value); continue; }
    if (!Object.keys(value).length) invalid();
    const predicate = Object.create(null);
    for (const [op,arg] of Object.entries(value)) {
      if (comparisons.has(op)) predicate[op] = literal(arg);
      else if (op === '$exists' && typeof arg === 'boolean') predicate[op] = arg;
      else if ((op === '$in' || op === '$nin') && Array.isArray(arg) && arg.length && arg.length <= 32) {
        predicate[op] = arg.map(literal);
      } else invalid();
    }
    out[key] = predicate;
  }
  return out;
}

function plan(target,input,limits) {
  if (!ownKeys(input,['object','filter','projection','sort','page','pageSize'])) invalid();
  const object = target.objects.find(o => o.name === input.object);
  if (!object) fail(403,'Choose an approved MongoDB collection.');
  const allowed = new Set(object.fields);
  const {filter = {}, projection = {}, sort = {}, page = 1, pageSize:requested = Math.min(100,limits.rows)} = input;
  if (!record(projection) || !record(sort) || !integer(page,1,10001) || !integer(requested,1,pilotLimits.rows)) invalid();
  const selection = Object.entries(projection);
  if (selection.some(([k,v]) => !allowed.has(k) || ![0,1,false,true].includes(v))) invalid();
  const include = selection.some(([k,v]) => k !== '_id' && v);
  const exclude = selection.some(([k,v]) => k !== '_id' && !v);
  if (include && exclude) invalid();
  const inclusionsOnly = include || (!exclude && selection.some(([,v]) => v));
  const columns = object.fields.filter(k => inclusionsOnly ? Boolean(projection[k]) && Object.hasOwn(projection,k) :
    !Object.hasOwn(projection,k) || Boolean(projection[k]));
  if (!columns.length) invalid();
  const fields = Object.fromEntries(columns.map(name => [name,1]));
  if (!columns.includes('_id')) fields._id = 0;
  const order = new Map(Object.entries(sort));
  if (order.size > 8 || [...order].some(([k,v]) => !allowed.has(k) || (v !== 1 && v !== -1))) invalid();
  if (allowed.has('_id') && !order.has('_id')) order.set('_id',1);
  if (page > 1 && !allowed.has('_id')) fail(400,'MongoDB pagination requires an approved _id field.');
  const pageSize = Math.min(requested,limits.rows);
  const skip = (page-1)*pageSize;
  if (skip > 10000) fail(400,'MongoDB page offset exceeds the browsing limit.');
  return {object,columns,fields,filter:findFilter(filter,allowed),order,page,pageSize,skip};
}

const readActions = new Set(['find','listCollections','listIndexes','listSearchIndexes','changeStream','collStats',
  'dbHash','dbStats','killCursors','planCacheRead']);
async function verifyIdentity(db,target,ctx) {
  const {authInfo:auth} = await db.command({connectionStatus:1,showPrivileges:true,maxTimeMS:ctx.remaining()}, {signal:ctx.signal});
  const users = auth?.authenticatedUsers, privileges = auth?.authenticatedUserPrivileges, roles = auth?.authenticatedUserRoles;
  if (!Array.isArray(users) || users.length !== 1 || users[0]?.user !== target.username ||
      users[0]?.db !== (target.authSource ?? target.database) || !Array.isArray(roles) || !roles.length ||
      !Array.isArray(privileges) || !privileges.length) policyError();
  const canRead = new Set();
  for (const p of privileges) {
    const r = p?.resource;
    if (!ownKeys(r,['db','collection']) || r.db !== target.database || typeof r.collection !== 'string' ||
        !Array.isArray(p.actions) || !p.actions.length || p.actions.some(a => !readActions.has(a))) policyError();
    if (p.actions.includes('find')) canRead.add(r.collection);
  }
  if (!canRead.has('') && target.objects.some(o => !canRead.has(o.name))) policyError();
}

async function useCursor(cursor,read) {
  try { return await read(cursor); }
  finally { await cursor.close(); }
}

async function verifyCollections(db,objects,ctx) {
  const names = new Set(objects.map(o => o.name));
  const cursor = db.listCollections({name:{ $in:[...names] }},{
    nameOnly:true,authorizedCollections:true,batchSize:16,maxTimeMS:ctx.remaining(),signal:ctx.signal
  });
  await useCursor(cursor, async c => {
    while (await c.hasNext()) {
      ctx.remaining();
      const entry = await c.next();
      if (entry?.type !== 'collection' || !names.delete(entry.name)) break;
    }
  });
  if (names.size) fail(424,'An approved MongoDB collection is missing, inaccessible or not a collection.');
}

async function metadata(db,objects,ctx,probe) {
  const result = {objects:[]};
  let used = envelopeBytes + bytes(result);
  for (const {name,fields} of objects) {
    const collection = db.collection(name);
    const schema = {name,fields:fields.map(name => ({name,type:'BSON'})),indexes:[]};
    used += bytes(schema) + Number(result.objects.length > 0);
    if (!probe && used > ctx.limits.bytes) tooLarge();
    const cursor = collection.listIndexes({batchSize:8,maxTimeMS:ctx.remaining(),signal:ctx.signal});
    await useCursor(cursor,async c => {
      while (await c.hasNext()) {
        ctx.remaining();
        const index = await c.next();
        const keys = Object.keys(index.key);
        if (probe || !keys.length || keys.some(k => !fields.includes(k)) || index.partialFilterExpression ||
            typeof index.name !== 'string' || index.name.length > 128) continue;
        const safe = {name:index.name,fields:keys,unique:index.unique === true || index.name === '_id_'};
        used += bytes(safe)+Number(schema.indexes.length > 0);
        if (used > ctx.limits.bytes) tooLarge();
        schema.indexes.push(safe);
      }
    });
    if (!probe) result.objects.push(schema);
    else {
      const key = fields.includes('_id') ? '_id' : fields[0];
      await useCursor(collection.find({},{projection:{_id:0,[key]:1},limit:1,batchSize:1,
        maxTimeMS:ctx.remaining(),signal:ctx.signal}), c => c.hasNext());
    }
  }
  return probe ? {ok:true} : result;
}

// Count emitted JSON tokens as we walk. In particular, never expand a large binary to base64,
// stringify an unbounded document, or convert an entire cursor batch to EJSON to check its size.
function rowWithin(doc,columns,room,ctx) {
  let used = 0, nodes = 0;
  const charge = n => { used += n; if (used > room) throw noRoom; };
  function text(s) {
    if (s.length+2 > room-used) throw noRoom;
    charge(bytes(s));
    return s;
  }
  function cell(v,json = false) {
    if (!(++nodes % 128)) ctx.remaining();
    if (typeof v === 'string') return text(v);
    if (typeof v === 'boolean' || v === null || (json && typeof v === 'number')) { charge(bytes(v)); return v; }
    if (v instanceof BSON.Binary && 4*Math.ceil(v.length()/3) > room-used) throw noRoom;
    if (v instanceof BSON.BSONValue) {
      // These two wrappers embed BSON values. Timestamp's t/i, in contrast, are JSON numbers.
      return cell(v.toExtendedJSON({relaxed:false}), !(v instanceof BSON.Code || v instanceof BSON.DBRef));
    }
    if (v instanceof Date || typeof v === 'number') {
      if (v instanceof Date && !Number.isFinite(v.getTime())) fail(422,'A BSON date cannot be represented losslessly.');
      return cell(BSON.EJSON.serialize(v,{relaxed:false}),true);
    }
    if (Array.isArray(v)) {
      charge(2);
      const a = [];
      for (const item of v) { if (a.length) charge(1); a.push(cell(item,json)); }
      return a;
    }
    if (!record(v)) fail(422,'A BSON value cannot be represented losslessly as canonical Extended JSON.');
    charge(2);
    const o = Object.create(null);
    let first = true;
    for (const key of Object.keys(v)) {
      charge(first ? 1 : 2);
      first = false;
      text(key);
      o[key] = cell(v[key],json);
    }
    return o;
  }
  charge(2);
  const row = [], absent = [];
  for (const [i,key] of columns.entries()) {
    if (i) charge(1);
    if (Object.hasOwn(doc,key)) row.push(cell(doc[key]));
    else { absent.push(i); row.push(cell(null)); }
  }
  return {row,absent,used};
}

async function query(db,q,ctx) {
  const {columns,page,pageSize} = q;
  const result = {columns,rows:[],missing:{},page,pageSize,nextPage:null,truncated:null,hasMore:false};
  const canPage = q.order.has('_id') && q.skip+pageSize <= 10000;
  let used = envelopeBytes + Math.max(bytes(result),bytes({...result,hasMore:true,truncated:'bytes'}),
    bytes({...result,hasMore:true,truncated:'rows',nextPage:canPage ? page+1 : null}));
  if (used > ctx.limits.bytes) tooLarge();
  const options = {projection:q.fields,sort:q.order.size ? q.order : undefined,skip:q.skip,limit:pageSize+1,batchSize:8,
    maxTimeMS:ctx.remaining(),signal:ctx.signal,allowDiskUse:false,promoteValues:false,promoteLongs:false,bsonRegExp:true};
  let missingRows = 0;
  await useCursor(db.collection(q.object.name).find(q.filter,options),async cursor => {
    while (await cursor.hasNext()) {
      ctx.remaining();
      const i = result.rows.length;
      if (i === pageSize) {
        result.hasMore = true;
        result.truncated = pageSize === ctx.limits.rows ? 'rows' : 'page';
        result.nextPage = canPage ? page+1 : null;
        break;
      }
      const doc = await cursor.next(), comma = Number(i > 0);
      try {
        const cell = rowWithin(doc,columns,ctx.limits.bytes-used-comma,ctx);
        const missing = cell.absent.length ? bytes(String(i))+1+bytes(cell.absent)+Number(missingRows > 0) : 0;
        if (used+comma+cell.used+missing > ctx.limits.bytes) throw noRoom;
        used += comma+cell.used+missing;
        result.rows.push(cell.row);
        if (missing) { result.missing[i] = cell.absent; missingRows++; }
      } catch (error) {
        if (error !== noRoom) throw error;
        result.hasMore = true;
        result.truncated = 'bytes';
        break;
      }
    }
  });
  return result;
}

export function createMongoReader(makeClient = (uri,options) => new MongoClient(uri,options), resolveAtlas = atlasMembers) {
  return async function mongoRead(target,password,operation,input = {},{signal,limits:configured} = {}) {
    const limits = settings(configured), uri = endpoint(target,password);
    const expires = performance.now()+limits.ms, timer = AbortSignal.timeout(limits.ms);
    const ctx = {limits,signal:signal ? AbortSignal.any([signal,timer]) : timer,remaining() {
      if (signal?.aborted) fail(409,'The MongoDB read was canceled or access changed.');
      const left = Math.ceil(expires-performance.now());
      if (timer.aborted || left <= 0) fail(504,'The MongoDB read deadline expired.');
      return left;
    }};
    ctx.remaining();
    inspectInput(input);
    if (!['test','metadata','query'].includes(operation) || (operation !== 'query' && Object.keys(input).length)) invalid();
    const q = operation === 'query' ? plan(target,input,limits) : null;
    const objects = q ? [q.object] : target.objects;
    let client;
    try {
      const ms = ctx.remaining();
      const clientOptions = {appName:'OpsDeck-MongoDB-reader',auth:{username:target.username,password},
        authSource:target.authSource ?? target.database,directConnection:true,tls:true,rejectUnauthorized:true,
        ...(target.ca ? {ca:target.ca} : {}),
        readPreference:'primary',retryReads:false,retryWrites:false,minPoolSize:0,maxPoolSize:1,maxConnecting:1,
        connectTimeoutMS:ms,serverSelectionTimeoutMS:ms,socketTimeoutMS:ms,waitQueueTimeoutMS:ms,
        mongodbLogComponentSeverities:{default:'off',command:'off',topology:'off',serverSelection:'off',connection:'off',client:'off'}};
      if (target.guided) {
        // Dial only approved SRV records. Never follow additional addresses advertised by a peer.
        let sawSecondary = false, tlsRejected = false;
        for (const {host,port} of await resolveAtlas(target.host,ctx.signal)) {
          const probeMs = Math.min(ctx.remaining(),2500);
          const candidate = makeClient(`mongodb://${host}:${port}/`,{...clientOptions,lookup:guidedAtlasLookup,
            connectTimeoutMS:probeMs,serverSelectionTimeoutMS:probeMs,
            checkServerIdentity:(_host,cert) => checkServerIdentity(host,cert)});
          try {
            const probeSignal = AbortSignal.any([ctx.signal,AbortSignal.timeout(probeMs)]);
            const hello = await candidate.db(target.database).command({hello:1},{signal:probeSignal});
            if (hello.isWritablePrimary || hello.msg === 'isdbgrid') {
              client = candidate;
              break;
            }
            sawSecondary = true;
          } catch (error) {
            const code = error?.cause?.code ?? error?.code;
            if ([13,18].includes(Number(code))) {
              fail(424,'MongoDB rejected the credentials or approved namespace permissions.');
            }
            tlsRejected ||= /CERT|TLS|SSL|VERIFY|ISSUER/.test(code ?? '');
          } finally {
            if (client !== candidate) await candidate.close().catch(() => {});
          }
        }
        if (!client) {
          ctx.remaining();
          if (sawSecondary) fail(502,'MongoDB Atlas has no reachable primary or router. Try again after the cluster recovers.');
          if (tlsRejected) fail(502,'Verified MongoDB Atlas TLS failed. Check the cluster hostname and certificate trust.');
          fail(502,'MongoDB Atlas is unreachable. Check the project IP access list and network connectivity.');
        }
      } else {
        client = makeClient(uri,{...clientOptions,checkServerIdentity:(_host,cert) => checkServerIdentity(target.host,cert)});
      }
      const db = client.db(target.database);
      await verifyIdentity(db,target,ctx);
      await verifyCollections(db,objects,ctx);
      const result = q ? await query(db,q,ctx) : await metadata(db,objects,ctx,operation === 'test');
      ctx.remaining();
      if (operation === 'test' && bytes(result)+envelopeBytes > limits.bytes) tooLarge();
      return result;
    } catch (error) {
      ctx.remaining();
      if (error instanceof TeamError) throw error;
      if ([13,18,26].includes(Number(error?.code))) fail(424,'MongoDB rejected the credentials or approved namespace permissions.');
      if (Number(error?.code) === 50 || error?.name === 'MongoNetworkTimeoutError') fail(504,'The MongoDB read timed out.');
      fail(502,'MongoDB read failed. Verify the enrolled endpoint, TLS trust and database availability.');
    } finally {
      if (client) await client.close().catch(() => {});
    }
  };
}

export const mongoRead = createMongoReader();
