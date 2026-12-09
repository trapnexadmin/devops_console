import { isIP } from 'node:net';
import pg from 'pg';
import { guidedPostgresSocket } from './guided-connections.mjs';
import Cursor from 'pg-cursor';
import { parse } from 'pgsql-ast-parser';
import { TeamError } from './errors.mjs';

const ceilings = { rows:1000, bytes:5 * 1024 * 1024, ms:30000 };
// sourceActions adds elapsedMs, an ISO timestamp and a UUID after rechecking the grant.
const envelopeBytes = Buffer.byteLength(JSON.stringify({
  elapsedMs:ceilings.ms, checkedAt:'0'.repeat(24), correlationId:'0'.repeat(36)
})) - 1;
const identifier = s => typeof s === 'string' && /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(s);
const integer = (n,min,max) => Number.isSafeInteger(n) && n >= min && n <= max;
const keys = (o,...allowed) => o !== null && typeof o === 'object' && !Array.isArray(o) &&
  Object.keys(o).every(k => allowed.includes(k));
const size = o => Buffer.byteLength(JSON.stringify(o));
const q = s => {
  if (!identifier(s)) throw new TeamError(424,'Invalid registered PostgreSQL identifier.');
  return `"${s}"`;
};
const table = o => `${q(o.schema)}.${q(o.name)}`;
const col = f => `r.${q(f)}`;
const unsupported = () => { throw new TeamError(400,'Use one simple SELECT of approved fields from the chosen PostgreSQL object.'); };
const tooLarge = () => { throw new TeamError(413,'PostgreSQL result metadata exceeds the configured limit. Narrow the scope.'); };
const outOfScope = () => { throw new TeamError(403,'Choose an approved PostgreSQL object and fields.'); };
const scopeError = () => new TeamError(424,'Use a dedicated read-only PostgreSQL identity scoped to the registered schemas, objects and columns; restrict executable routines.');

function validateTarget(t,password) {
  const valid = t?.provider === 'postgresql' && typeof t.host === 'string' && t.host.length <= 253 &&
    (isIP(t.host) || t.host.split('.').every(p => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(p))) &&
    integer(t.port,1,65535) && identifier(t.database) && typeof t.username === 'string' &&
    t.username.trim().length && t.username.length <= 128 && !/[\x00-\x1f\x7f]/.test(t.username) &&
    (t.ca === undefined || (typeof t.ca === 'string' && t.ca.includes('-----BEGIN CERTIFICATE-----'))) &&
    Array.isArray(t.objects) && integer(t.objects.length,1,64) && t.objects.every(o =>
      identifier(o?.schema) && !/^(?:pg_|information_schema$)/i.test(o.schema) && identifier(o.name) &&
      Array.isArray(o.fields) && integer(o.fields.length,1,64) && o.fields.every(identifier) &&
      new Set(o.fields).size === o.fields.length) &&
    new Set(t.objects.map(o => `${o.schema}.${o.name}`)).size === t.objects.length;
  if (!valid) throw new TeamError(424,'Invalid registered PostgreSQL destination or scope.');
  if (typeof password !== 'string' || !password || password.includes('\0') || Buffer.byteLength(password) > 1024) {
    throw new TeamError(400,'Supply the password for the enrolled PostgreSQL identity.');
  }
}

function parseSelect(sql) {
  if (typeof sql !== 'string' || !sql.trim() || Buffer.byteLength(sql) > 4096) unsupported();
  // Bound grammar-parser work before parsing. Comments and multiple statements are not needed.
  const token = /\s+|'(?:[^'\0]|'')*'|"[A-Za-z_][A-Za-z0-9_]{0,62}"|[A-Za-z_][A-Za-z0-9_]*|-?\d+|<=|>=|!=|<>|[(),.*=<>;]/gy;
  let count = 0, depth = 0, ended = false;
  while (token.lastIndex < sql.length) {
    const word = token.exec(sql)?.[0];
    if (!word) unsupported();
    if (!word.trim()) continue;
    if (++count > 192 || ended) unsupported();
    if (word === '(' && ++depth > 4) unsupported();
    if (word === ')' && --depth < 0) unsupported();
    ended = word === ';';
  }
  if (depth !== 0) unsupported();
  let statements;
  try { statements = parse(sql); } catch { unsupported(); }
  const [s] = statements;
  if (statements.length !== 1 || s?.type !== 'select' || !keys(s,'type','columns','from','where','orderBy','limit') ||
      !Array.isArray(s.from) || s.from.length !== 1 || !Array.isArray(s.columns) || !integer(s.columns.length,1,64)) unsupported();
  return s;
}

function queryPlan(input,objects,limits) {
  if (!keys(input,'object','sql','page','pageSize')) unsupported();
  const object = objects.find(o => `${o.schema}.${o.name}` === input.object);
  if (!object) outOfScope();
  const page = input.page === undefined ? 1 : input.page;
  const browse = input.sql === undefined;
  const pageSize = input.pageSize === undefined ? (browse ? Math.min(100,limits.rows) : limits.rows) : input.pageSize;
  if (!integer(page,1,10001) || !integer(pageSize,1,limits.rows) || (page-1)*pageSize > 10000 || (!browse && page !== 1)) {
    throw new TeamError(400,'Use a bounded page size and offset. SQL selections do not support later pages.');
  }
  const plan = {object,browse,columns:object.fields,where:'',order:[],values:[],offset:(page-1)*pageSize,cap:pageSize,lookahead:true};
  if (browse) return plan;
  const s = parseSelect(input.sql);
  const from = s.from[0];
  if (!keys(from,'type','name') || from.type !== 'table' || !keys(from.name,'schema','name')) unsupported();
  if (from.name.name !== object.name || (from.name.schema !== undefined && from.name.schema !== object.schema)) outOfScope();
  function field(expr,star = false) {
    if (!keys(expr,'type','name') || expr.type !== 'ref') unsupported();
    if (!(star && expr.name === '*') && !object.fields.includes(expr.name)) outOfScope();
    return expr.name;
  }
  plan.columns = s.columns.map(c => {
    if (!keys(c,'expr')) unsupported();
    return field(c.expr,s.columns.length === 1);
  });
  if (plan.columns[0] === '*') plan.columns = object.fields;
  if (new Set(plan.columns).size !== plan.columns.length) unsupported();
  function predicate(p,depth = 0) {
    if (depth > 8) unsupported();
    if (p?.type === 'unary' && keys(p,'type','op','operand') && ['IS NULL','IS NOT NULL'].includes(p.op)) {
      return `${col(field(p.operand))} ${p.op}`;
    }
    if (p?.type !== 'binary' || !keys(p,'type','op','left','right')) unsupported();
    if (p.op === 'AND') return `(${predicate(p.left,depth+1)} AND ${predicate(p.right,depth+1)})`;
    if (!['=','!=','<>','<','>','<=','>='].includes(p.op)) unsupported();
    const f = field(p.left);
    const literal = p.right;
    if (!keys(literal,'type','value') || !(literal.type === 'integer' && Number.isSafeInteger(literal.value) ||
      literal.type === 'boolean' && typeof literal.value === 'boolean' ||
      literal.type === 'string' && typeof literal.value === 'string' && Buffer.byteLength(literal.value) <= 1024)) unsupported();
    plan.values.push(literal.value);
    return `${col(f)} OPERATOR(pg_catalog.${p.op === '!=' ? '<>' : p.op}) $${plan.values.length}`;
  }
  if (s.where !== undefined) plan.where = ` WHERE ${predicate(s.where)}`;
  if (s.orderBy !== undefined) {
    if (!Array.isArray(s.orderBy) || !integer(s.orderBy.length,1,8)) unsupported();
    plan.order = s.orderBy.map(o => {
      if (!keys(o,'by','order') || (o.order !== undefined && !['ASC','DESC'].includes(o.order))) unsupported();
      return `${col(field(o.by))} ${o.order ?? 'ASC'}`;
    });
  }
  if (s.limit !== undefined) {
    const n = s.limit?.limit;
    if (!keys(s.limit,'limit') || !keys(n,'type','value') || n.type !== 'integer' || !integer(n.value,0,Number.MAX_SAFE_INTEGER)) unsupported();
    plan.lookahead = n.value > plan.cap;
    plan.cap = Math.min(plan.cap,n.value);
  }
  return plan;
}

// Check effective privileges, including roles the login could assume. Never return names of other objects.
// Public catalog access and temporary workspace privileges are not application data grants.
const scopeSQL = `
  WITH roles AS MATERIALIZED (SELECT oid,rolname,rolsuper,rolcreatedb,rolcreaterole,rolreplication,rolbypassrls
    FROM pg_roles WHERE pg_has_role(oid,'MEMBER')),
  schemas AS MATERIALIZED (SELECT oid,nspname FROM pg_namespace
    WHERE left(nspname,3) <> 'pg_' AND nspname <> 'information_schema'),
  approved AS (SELECT * FROM jsonb_to_recordset($1::jsonb) AS a(schema text,name text,fields text[])),
  objects AS MATERIALIZED (SELECT c.oid,c.relkind,n.oid AS ns,a.fields
    FROM schemas n JOIN pg_class c ON c.relnamespace=n.oid
    LEFT JOIN approved a ON a.schema=n.nspname AND a.name=c.relname
    WHERE c.relkind IN ('r','p','v','m','f','S'))
  SELECT session_user=$2 AND current_user=$2 AND current_database()=$3 AND current_setting('transaction_read_only')='on'
    AND current_setting('server_encoding')='UTF8' AS expected,
    EXISTS (SELECT FROM roles r WHERE rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls
      OR left(rolname,3)='pg_' OR has_database_privilege(r.oid,current_database(),'CREATE'))
    OR EXISTS (SELECT FROM roles r,schemas n WHERE has_schema_privilege(r.oid,n.oid,'CREATE'))
    OR EXISTS (SELECT FROM roles r,schemas n JOIN pg_proc p ON p.pronamespace=n.oid
      WHERE has_schema_privilege(r.oid,n.oid,'USAGE') AND has_function_privilege(r.oid,p.oid,'EXECUTE'))
    OR EXISTS (SELECT FROM roles r,objects o WHERE has_schema_privilege(r.oid,o.ns,'USAGE') AND
      CASE WHEN o.relkind='S' THEN has_sequence_privilege(r.oid,o.oid,'SELECT,USAGE,UPDATE') ELSE
        has_table_privilege(r.oid,o.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        OR CASE WHEN current_setting('server_version_num')::integer >= 170000 THEN has_table_privilege(r.oid,o.oid,'MAINTAIN') ELSE false END
        OR has_any_column_privilege(r.oid,o.oid,'INSERT,UPDATE,REFERENCES')
        OR EXISTS (SELECT FROM pg_attribute c WHERE c.attrelid=o.oid AND c.attnum>0 AND NOT c.attisdropped
          AND (o.fields IS NULL OR NOT c.attname=ANY(o.fields)) AND has_column_privilege(r.oid,o.oid,c.attnum,'SELECT'))
      END) AS broad`;

const columnSQL = `
  SELECT c.oid,c.relkind,a.attname,t.typname,tn.nspname AS type_schema
  FROM pg_namespace n JOIN pg_class c ON c.relnamespace=n.oid
  JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped
  JOIN pg_type t ON t.oid=a.atttypid JOIN pg_namespace tn ON tn.oid=t.typnamespace
  WHERE n.nspname=$1 AND c.relname=$2 AND a.attname=ANY($3::text[]) AND c.relkind IN ('r','p','v','m')`;
const indexesSQL = `
  SELECT i.relname AS name,k.fields,x.indisunique AS unique,x.indisprimary AS primary,
    x.indisunique AND k.stable AND am.amname='btree' AS stable
  FROM pg_index x JOIN pg_class i ON i.oid=x.indexrelid JOIN pg_am am ON am.oid=i.relam
  CROSS JOIN LATERAL (SELECT array_agg(a.attname::text ORDER BY u.ord) FILTER (WHERE u.ord<=x.indnkeyatts) AS fields,
    bool_and(a.attname=ANY($2::text[])) AS permitted,
    bool_and(a.attnotnull AND oc.opcdefault AND oc.opcnamespace='pg_catalog'::regnamespace
      AND x.indcollation[u.ord-1]=a.attcollation) FILTER (WHERE u.ord<=x.indnkeyatts) AS stable
    FROM unnest(x.indkey) WITH ORDINALITY AS u(num,ord)
    JOIN pg_attribute a ON a.attrelid=x.indrelid AND a.attnum=u.num
    LEFT JOIN pg_opclass oc ON oc.oid=x.indclass[u.ord-1]) k
  WHERE x.indrelid=$1::oid AND x.indisvalid AND x.indisready AND x.indislive AND x.indpred IS NULL
    AND x.indexprs IS NULL AND k.permitted ORDER BY stable DESC NULLS LAST,x.indisprimary DESC,x.indnkeyatts,i.relname`;
const constraintsSQL = `
  SELECT c.conname AS name,CASE c.contype WHEN 'p' THEN 'primary key' WHEN 'u' THEN 'unique'
    WHEN 'f' THEN 'foreign key' WHEN 'c' THEN 'check' WHEN 'x' THEN 'exclusion' WHEN 'n' THEN 'not null' END AS type,
    array_agg(a.attname::text ORDER BY k.ord) AS fields
  FROM pg_constraint c CROSS JOIN unnest(c.conkey) WITH ORDINALITY k(num,ord)
  LEFT JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.num
  WHERE c.conrelid=$1::oid AND c.contype IN ('p','u','f','c','x','n') AND cardinality(c.conkey)<=64
  GROUP BY c.oid,c.conname,c.contype HAVING bool_and(COALESCE(a.attname=ANY($2::text[]),false)) ORDER BY c.conname`;
const scalarTypes = new Set(('bool int2 int4 int8 oid numeric float4 float8 text varchar bpchar name bytea ' +
  'date time timetz timestamp timestamptz interval uuid inet cidr macaddr macaddr8').split(' '));
const kinds = {r:'table',p:'partitioned table',v:'view',m:'materialized view'};

async function describe(db,o) {
  const {rows} = await db.query(columnSQL,[o.schema,o.name,o.fields]);
  if (rows.length !== o.fields.length) throw new TeamError(424,'An approved PostgreSQL object or column is missing or unsupported.');
  const types = new Map(rows.map(r => [r.attname,r.typname]));
  if (rows.some(r => r.type_schema !== 'pg_catalog' || !scalarTypes.has(r.typname))) {
    throw new TeamError(424,'Enroll only supported built-in scalar PostgreSQL column types.');
  }
  const {oid,relkind} = rows[0];
  // Ordinary inheritance does not guarantee a unique key across children. Registered partitions use their parent.
  const source = `${relkind === 'r' ? 'ONLY ' : ''}${table(o)} AS r`;
  return {oid,source,types,meta:{schema:o.schema,name:o.name,kind:kinds[relkind],
    fields:o.fields.map(name => ({name,type:types.get(name)})),indexes:[],constraints:[]}};
}

async function stream(db,sql,values,visit) {
  const cursor = db.query(new Cursor(sql,values,{rowMode:'array'}));
  while (true) {
    const [row] = await cursor.read(1);
    if (!row || visit(row) === false) break;
  }
  // Errors/abort instead destroy the dedicated session (and its portal/transaction) in postgresRead.
  await cursor.close();
}

async function inspect(db,objects,testing,limits) {
  const result = {objects:[]};
  let used = size(result) + envelopeBytes;
  let entries = 0;
  if (!testing && objects.length > limits.rows) tooLarge();
  function charge(count,bytes) {
    entries += count;
    used += bytes;
    if (entries > ceilings.rows || used > limits.bytes) tooLarge();
  }
  for (const o of objects) {
    const {meta,oid,source} = await describe(db,o);
    // LIMIT 1 traverses a real approved read but returns only a constant, even for a huge first row.
    await db.query(`SELECT true FROM (SELECT ${o.fields.map(col).join(',')} FROM ${source} LIMIT ${testing ? '1' : '0'}) approved`);
    if (!testing) {
      charge(1+o.fields.length,size(meta)+(result.objects.length ? 1 : 0));
      result.objects.push(meta);
    }
    for (const [slot,sql] of [['indexes',indexesSQL],['constraints',constraintsSQL]]) {
      if (testing) { await db.query(sql+' LIMIT 1',[oid,o.fields]); continue; }
      await stream(db,sql,[oid,o.fields],row => {
        const [name,fields,unique,primary,stable] = row;
        const item = slot === 'indexes' ? {name,fields,unique,primary,stable} : {name,type:row[1],fields:row[2]};
        charge(1,size(item)+(meta[slot].length ? 1 : 0));
        meta[slot].push(item);
      });
    }
  }
  return testing ? {verified:true} : result;
}

async function selectRows(db,plan,limits) {
  const {object,columns,values} = plan;
  const {types,source,oid} = await describe(db,object);
  if (plan.browse) {
    const {rows} = await db.query(indexesSQL+' LIMIT 1',[oid,object.fields]);
    if (!rows[0]?.stable) throw new TeamError(400,'Browsing requires an approved non-null unique key. Use one bounded SQL selection instead.');
    plan.order = rows[0].fields.map(f => `${col(f)} ASC`);
  }
  const result = {columns,rows:[],truncated:null,hasMore:false};
  const room = limits.bytes - envelopeBytes - Math.max(size(result),size({...result,truncated:'bytes',hasMore:true}));
  if (room < 0) tooLarge();
  const budget = `$${values.push(room)}::bigint`;
  const text = columns.map(f => `${col(f)}::pg_catalog.text`);
  // octet_length on text/bytea reads the original (not compressed) TOAST length without sending/detoasting it.
  // Guard raw size first, then JSON escaping. A sentinel, never a partial cell or oversized row, crosses TLS.
  const lengths = columns.map((f,i) => {
    const type = types.get(f);
    if (type === 'bytea') return `COALESCE(2::bigint*octet_length(${col(f)})+2,0)`;
    const value = ['bpchar','text','varchar'].includes(type) ? col(f) : text[i];
    return `COALESCE(octet_length(${value}),0)::bigint`;
  });
  const payload = `CASE WHEN ${lengths.join('+')}<=${budget} THEN to_json(ARRAY[${text.join(',')}])::text END`;
  const order = plan.order.length ? ` ORDER BY ${plan.order.join(',')}` : '';
  const limit = `$${values.push(plan.cap+(plan.lookahead ? 1 : 0))}::bigint`;
  const offset = plan.offset ? ` OFFSET $${values.push(plan.offset)}::bigint` : '';
  const sql = `SELECT CASE WHEN octet_length(bounded.p)<=${budget} THEN bounded.p END FROM ${source}
    CROSS JOIN LATERAL (SELECT ${payload} AS p) AS bounded${plan.where}${order} LIMIT ${limit}${offset}`;
  let used = 0;
  await stream(db,sql,values,([p]) => {
    if (result.rows.length >= plan.cap) result.truncated = plan.browse ? 'page' : 'rows';
    else if (p === null) result.truncated = 'bytes';
    else {
      const row = JSON.parse(p);
      used += size(row)+(result.rows.length ? 1 : 0);
      if (used <= room) { result.rows.push(row); return true; }
      result.truncated = 'bytes';
    }
    result.hasMore = true;
    return false;
  });
  return result;
}

function safeError(e) {
  if (e instanceof TeamError) return e;
  if (['57014','55P03','ETIMEDOUT'].includes(e?.code) || e?.message === 'timeout expired') {
    return new TeamError(504,'The PostgreSQL statement, lock wait or connection timed out.');
  }
  if (e?.code === '42501') {
    return new TeamError(424,/permission denied for schema/i.test(e.message) ?
      'PostgreSQL denied schema access (42501). Ask the DBA to grant scoped schema USAGE.' :
      'PostgreSQL denied object access (42501). Ask the DBA to grant SELECT on the approved table or columns.');
  }
  if (['28P01','28000','3D000'].includes(e?.code)) return new TeamError(424,'PostgreSQL rejected the registered identity, password or database.');
  if (['42P01','42703','3F000'].includes(e?.code)) return new TeamError(424,'An approved PostgreSQL object or column is unavailable.');
  if (/^(?:22|42883)/.test(e?.code ?? '')) return new TeamError(400,'The PostgreSQL filter or ordering is not valid for this column type.');
  if (/CERT|TLS|SSL|VERIFY|ISSUER/.test(e?.code ?? '') || /\b(?:SSL|TLS|certificate)\b/i.test(e?.message ?? '')) {
    return new TeamError(502,'Verified PostgreSQL TLS failed. Check the registered hostname and trusted CA.');
  }
  if (['ENOTFOUND','ECONNREFUSED','ECONNRESET','EHOSTUNREACH','EAI_AGAIN','ENETUNREACH','EPIPE'].includes(e?.code) ||
      /connection terminated/i.test(e?.message ?? '')) return new TeamError(502,'The registered PostgreSQL endpoint is unreachable.');
  return new TeamError(502,'The registered PostgreSQL read failed.');
}

export async function postgresRead(target,password,operation,input = {},{signal,limits = {}} = {}) {
  const cap = {};
  for (const [key,max] of Object.entries(ceilings)) {
    const n = limits[key] ?? max;
    if (!Number.isSafeInteger(n) || n < 1) throw new TeamError(400,'Invalid PostgreSQL read limits.');
    cap[key] = Math.min(n,max);
  }
  const expires = performance.now()+cap.ms;
  const canceled = () => new TeamError(409,'The PostgreSQL read was canceled.');
  const timedOut = () => new TeamError(504,'The PostgreSQL read deadline expired.');
  if (signal?.aborted) throw canceled();
  validateTarget(target,password);
  const objects = target.objects.map(({schema,name,fields}) => ({schema,name,fields:[...fields]}));
  const {username,database} = target;
  const plan = operation === 'query' ? queryPlan(input,objects,cap) : null;
  if (!plan && (!['test','metadata'].includes(operation) || !keys(input))) unsupported();
  if (performance.now() >= expires) throw timedOut();
  const db = new pg.Client({
    host:target.host,port:target.port,database,user:username,password,
    ...(target.guided ? {stream:guidedPostgresSocket} : {}),
    ssl:{rejectUnauthorized:true,minVersion:'TLSv1.2',...(target.ca ? {ca:target.ca} : {})},sslnegotiation:'postgres',
    application_name:'opsdeck-pg-reader',client_encoding:'UTF8',replication:'false',enableChannelBinding:true,
    options:'-c search_path=pg_catalog -c default_transaction_read_only=on -c bytea_output=hex -c timezone=UTC -c datestyle=ISO,YMD -c client_connection_check_interval=100',
    connectionTimeoutMillis:cap.ms,statement_timeout:cap.ms,lock_timeout:Math.min(1500,cap.ms),idle_in_transaction_session_timeout:cap.ms
  });
  const stopped = Promise.withResolvers();
  const abort = () => stopped.reject(canceled());
  const failed = e => stopped.reject(e);
  const timer = setTimeout(() => stopped.reject(timedOut()),Math.max(1,expires-performance.now()));
  signal?.addEventListener('abort',abort,{once:true});
  db.on('error',failed);
  try {
    return await Promise.race([stopped.promise,(async () => {
      await db.connect();
      if (!db.connection.stream.encrypted || !db.connection.stream.authorized) throw new TeamError(502,'Verified PostgreSQL TLS is required.');
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const {rows:[scope]} = await db.query(scopeSQL,[JSON.stringify(objects),username,database]);
      if (!scope?.expected || scope.broad) throw scopeError();
      const result = plan ? await selectRows(db,plan,cap) : await inspect(db,objects,operation === 'test',cap);
      if (size(result) > cap.bytes) tooLarge();
      await db.query('ROLLBACK');
      await db.end();
      if (performance.now() >= expires) throw timedOut();
      return result;
    })()]);
  } catch (e) { throw safeError(e); }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort',abort);
    db.removeListener('error',failed);
    db.on('error',() => {}); // pg can emit the disconnect error after the caller has already been canceled.
    db.connection.stream.destroy();
  }
}
