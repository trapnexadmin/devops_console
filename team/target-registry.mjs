import { createHash, createPrivateKey } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { isIP } from 'node:net';
import { ConfigurationError } from './runtime.mjs';
import { awsRegistration, emailRegistration } from './monitor-config.mjs';

export const pilotLimits = Object.freeze({ ms:30000, rows:1000, bytes:5 * 1024 * 1024 });
const identifier = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/;
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const environments = ['development','staging','production'];
const validId = value => typeof value === 'string' && identifier.test(value) &&
  !['__proto__','constructor','prototype'].includes(value);
const integer = (value,min,max) => Number.isSafeInteger(value) && value >= min && value <= max;
const cleanText = (value,max) => typeof value === 'string' && value.trim().length && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const allowedKeys = (obj,keys) => record(obj) && Object.keys(obj).every(key => keys.includes(key));
function requireConfig(ok, hint) {
  if (!ok) throw new ConfigurationError('Invalid OPSDECK_TARGET_REGISTRY: ' + hint + '.');
}
function requireIdentity(raw) {
  requireConfig(record(raw) && typeof raw.id === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(raw.id) &&
    typeof raw.workspace === 'string' && uuid.test(raw.workspace) && cleanText(raw.label,100) &&
    environments.includes(raw.environment),'invalid target identity, label or environment');
}
const hostname = value => value.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part));
export function awsRole({roleArn,region}) {
  return typeof roleArn === 'string' && roleArn.length <= 512 &&
    /^arn:aws:iam::[0-9]{12}:role\/(?:[\w+=,.@-]+\/)*[\w+=,.@-]+$/.test(roleArn) &&
    typeof region === 'string' &&
    /^(?:af|ap|ca|eu|il|me|mx|sa|us)-(?:central|east|north|northeast|northwest|south|southeast|southwest|west)-[1-9][0-9]?$/.test(region);
}
function awsInventoryRegistry(entries = []) {
  requireConfig(Array.isArray(entries) && entries.length <= 256,'expected up to 256 AWS inventory registrations');
  const result = new Map();
  for (const raw of entries) {
    requireIdentity(raw);
    requireConfig(allowedKeys(raw,['workspace','id','label','environment','roleArn','region']) &&
      awsRole(raw),
      'invalid AWS inventory role or commercial region');
    const key = raw.workspace + '/' + raw.id;
    requireConfig(!result.has(key),'duplicate AWS inventory registration');
    result.set(key,{...raw,externalId:'opsdeck-' + raw.workspace + '-' + raw.id});
  }
  return result;
}
function managedDatabaseRegistry(entries = [], targets) {
  requireConfig(Array.isArray(entries) && entries.length <= 128,'expected up to 128 managed databases');
  const result = new Map();
  const identities = new Set();
  for (const raw of entries) {
    requireIdentity(raw);
    const {workspace,id,provider,engine,resourceId,sourceTarget,readers = []} = raw;
    const aws = provider === 'rds';
    const common = ['workspace','id','label','environment','provider','engine','resourceId','sourceTarget','readers'];
    requireConfig(allowedKeys(raw,[...common,...(aws ? ['roleArn','region','instanceIdentifier'] : ['tokenFile'])]) &&
      Array.isArray(readers) && readers.length <= 128 && readers.every(value=>typeof value==='string' && uuid.test(value)) &&
      new Set(readers).size === readers.length && typeof resourceId === 'string','invalid managed database registration or readers');
    if (aws) {
      requireConfig(engine==='postgresql' && awsRole(raw) && /^db-[A-Z0-9]{10,64}$/.test(resourceId) &&
        typeof raw.instanceIdentifier === 'string' && /^(?!.*--)[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(raw.instanceIdentifier),
        'invalid RDS PostgreSQL resource ID, role, region or instance identifier');
    } else {
      requireConfig(provider==='digitalocean' && ['postgresql','mongodb'].includes(engine) && uuid.test(resourceId) &&
        typeof raw.tokenFile === 'string' && isAbsolute(raw.tokenFile) && raw.tokenFile.length<=512 && !raw.tokenFile.includes('\0'),
        'invalid DigitalOcean database registration or token file');
    }
    if (sourceTarget !== undefined) {
      const source = targets.get(workspace+'/'+sourceTarget);
      requireConfig(typeof sourceTarget === 'string' && source?.provider===engine && source.environment===raw.environment,
        'managed database source must have the same workspace, environment and engine');
    }
    const key = workspace+'/'+id;
    const identity = JSON.stringify([workspace,provider,aws?raw.roleArn.split(':')[4]:null,aws?raw.region:null,resourceId]);
    requireConfig(!result.has(key) && !identities.has(identity),'duplicate managed database registration');
    identities.add(identity);
    result.set(key,{...raw,readers,...(aws ? {externalId:'opsdeck-db-'+workspace+'-'+id} : {})});
  }
  return result;
}
function endpointRegistry(entries = []) {
  requireConfig(Array.isArray(entries) && entries.length <= 32,'expected at most 32 monitors');
  const monitors = new Map();
  for (const raw of entries) {
    requireIdentity(raw);
    requireConfig(allowedKeys(raw,['id','workspace','label','environment','url','intervalSeconds','timeoutMs',
      'failureThreshold','recoveryThreshold','severity','aws','email','runbook']),'unexpected monitor fields');
    const url = typeof raw.url === 'string' && raw.url.length <= 500 && !/[\x00-\x20\\]/.test(raw.url)
      ? URL.parse(raw.url) : null;
    requireConfig(url?.protocol === 'https:' && url.hostname.length <= 253 && !isIP(url.hostname) &&
      url.hostname.includes('.') && hostname(url.hostname) && !url.port && !url.username && !url.password &&
      !url.href.includes('?') && !url.href.includes('#'),'monitors require an HTTPS hostname and path on port 443');
    const {id,workspace,label,environment,intervalSeconds = 20,timeoutMs = 5000,
      failureThreshold = 2,recoveryThreshold = 1,severity = 'warning'} = raw;
    requireConfig(integer(intervalSeconds,15,300) && integer(timeoutMs,1000,10000) &&
      integer(failureThreshold,1,10) && integer(recoveryThreshold,1,10) &&
      ['warning','critical'].includes(severity),'invalid monitor timing or severity');
    const key = workspace + '/' + id;
    requireConfig(!monitors.has(key),'duplicate workspace monitor ID');
    const aws = awsRegistration(raw.aws,requireConfig);
    const email = emailRegistration(raw.email,requireConfig);
    const runbook = cleanText(raw.runbook,500) ? URL.parse(raw.runbook) : null;
    requireConfig(raw.runbook === undefined || (runbook?.protocol === 'https:' && !runbook.username && !runbook.password &&
      !runbook.search && !runbook.hash),'enter a public HTTPS runbook URL');
    monitors.set(key,{
      id,workspace,label,environment,intervalSeconds,timeoutMs,failureThreshold,recoveryThreshold,severity,
      hostname:url.hostname,path:url.pathname,aws,email,runbook:runbook?.href,
      digest:createHash('sha256').update(JSON.stringify([url.href,environment])).digest('hex')
    });
  }
  return monitors;
}
async function fileValue(path, hint) {
  requireConfig(typeof path === 'string' && isAbsolute(path), hint + ' requires an absolute mounted file path');
  try { return await readFile(path,'utf8'); }
  catch { throw new ConfigurationError('Cannot read ' + hint + ' in OPSDECK_TARGET_REGISTRY.'); }
}

// Only deployment-owned records can introduce hosts, object names, repository IDs or key paths.
export async function loadTargetRegistry(text, control = {}) {
  const targets = new Map();
  const limits = { ...pilotLimits };
  if (text === undefined) return { targets,limits,monitors:new Map(),awsInventory:new Map(),managedDatabases:new Map() };
  let config;
  try { config = JSON.parse(text); }
  catch { throw new ConfigurationError('OPSDECK_TARGET_REGISTRY must be JSON.'); }
  requireConfig(allowedKeys(config,['limits','targets','monitors','awsInventory','operationGrants','managedDatabases']) && Array.isArray(config.targets) && config.targets.length <= 256,'expected a targets array');
  if (config.limits !== undefined) {
    requireConfig(allowedKeys(config.limits,Object.keys(limits)),'unexpected limits');
    for (const [key,value] of Object.entries(config.limits)) {
      requireConfig(integer(value,key === 'bytes' ? 4096 : 1,pilotLimits[key]),'limit outside pilot range: '+key);
      limits[key] = value;
    }
  }
  for (const raw of config.targets) {
    const common = ['id','workspace','label','environment','provider'];
    requireIdentity(raw);
    const target = Object.fromEntries(common.map(key => [key,raw[key]]));
    const key = target.workspace + '/' + target.id;
    requireConfig(!targets.has(key),'duplicate workspace target ID');
    let privateKey;
    if (target.provider === 'github') {
      requireConfig(allowedKeys(raw,[...common,'appId','privateKeyFile','installationId','repository','repositoryId','workflows']) &&
        [raw.appId,raw.installationId,raw.repositoryId].every(v => integer(v,1,Number.MAX_SAFE_INTEGER)) &&
        typeof raw.repository === 'string' && /^[\w-]+\/[\w.-]+$/.test(raw.repository) &&
        !['.','..'].includes(raw.repository.split('/')[1]),'invalid GitHub App/repository registration');
      const workflows = raw.workflows ?? {};
      requireConfig(record(workflows) && Object.entries(workflows).every(([id,label]) => /^[1-9]\d*$/.test(id) && cleanText(label,100)),'invalid workflow mapping');
      Object.assign(target,{appId:raw.appId,installationId:raw.installationId,repositoryId:raw.repositoryId,repository:raw.repository,workflows});
      privateKey = await fileValue(raw.privateKeyFile,'GitHub App key');
      try { requireConfig(createPrivateKey(privateKey).asymmetricKeyType === 'rsa','expected an RSA GitHub App key'); }
      catch { throw new ConfigurationError('Invalid GitHub App signing key in OPSDECK_TARGET_REGISTRY.'); }
    } else {
      const pg = target.provider === 'postgresql';
      requireConfig((pg || target.provider === 'mongodb') &&
        allowedKeys(raw,[...common,'host','port','database','username','objects','caFile',...(!pg ? ['authSource'] : [])]),'unsupported database registration');
      requireConfig(typeof raw.host === 'string' && raw.host.length <= 253 &&
        (isIP(raw.host) || hostname(raw.host)) &&
        integer(raw.port,1,65535) && validId(raw.database) && cleanText(raw.username,128),'invalid database endpoint or identity');
      requireConfig(!(pg && raw.database === control.database && raw.port === Number(control.port) &&
        raw.host.toLowerCase() === control.host?.toLowerCase()),'the control-plane database cannot be enrolled');
      requireConfig(Array.isArray(raw.objects) && raw.objects.length > 0 && raw.objects.length <= 64,'list 1-64 approved objects');
      const names = new Set();
      const objects = raw.objects.map(obj => {
        requireConfig(allowedKeys(obj,pg ? ['schema','name','fields'] : ['name','fields']) && validId(obj.name) &&
          (!pg || (validId(obj.schema) && !/^(?:pg_|information_schema$)/i.test(obj.schema))) &&
          Array.isArray(obj.fields) && obj.fields.length > 0 && obj.fields.length <= 64 &&
          obj.fields.every(validId) && new Set(obj.fields).size === obj.fields.length,'invalid approved object or fields');
        const name = pg ? obj.schema+'.'+obj.name : obj.name;
        requireConfig(!names.has(name),'duplicate approved object');
        names.add(name);
        return { ...(pg ? {schema:obj.schema} : {}),name:obj.name,fields:obj.fields };
      });
      if (!pg && raw.authSource !== undefined) requireConfig(validId(raw.authSource),'invalid MongoDB authentication database');
      Object.assign(target,{host:raw.host.toLowerCase(),port:raw.port,database:raw.database,username:raw.username,objects});
      if (!pg) target.authSource = raw.authSource ?? raw.database;
      if (raw.caFile !== undefined) target.ca = await fileValue(raw.caFile,'database CA');
    }
    // Repointing a registration must not forward old credentials to a different endpoint.
    target.digest = createHash('sha256').update(JSON.stringify(target)).digest('hex');
    if (privateKey) target.privateKey = privateKey;
    targets.set(key,target);
  }
  const operationGrants = config.operationGrants ?? [];
  requireConfig(Array.isArray(operationGrants) && operationGrants.length<=128 && operationGrants.every(g=>
    allowedKeys(g,['workspace','connection','operator','server','actions']) &&
    [g.workspace,g.connection,g.operator].every(value=>typeof value==='string' && uuid.test(value)) &&
    typeof g.server==='string' && /^(?:[1-9][0-9]*|i-[a-f0-9]{8,17})$/.test(g.server) &&
    Array.isArray(g.actions) && g.actions.length>0 && g.actions.every(a=>['start','stop','reboot'].includes(a))),
    'invalid staging operation grant');
  return { targets,limits,operationGrants,monitors:endpointRegistry(config.monitors),awsInventory:awsInventoryRegistry(config.awsInventory),
    managedDatabases:managedDatabaseRegistry(config.managedDatabases,targets) };
}
