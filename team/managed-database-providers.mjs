import { open } from 'node:fs/promises';
import { RDSClient, DescribeDBInstancesCommand, DescribeDBSnapshotsCommand } from '@aws-sdk/client-rds';
import { fromTemporaryCredentials } from '@aws-sdk/credential-providers';
import { TeamError } from './errors.mjs';

const text = value => typeof value === 'string' && !/[\x00-\x1f\x7f]/.test(value) ? value.slice(0,160) : null;
const number = value => Number.isFinite(value) && value >= 0 ? value : null;
const iso = value => (value instanceof Date || typeof value === 'string') &&
  Number.isFinite(new Date(value).valueOf()) ? new Date(value).toISOString() : null;
const endpoint = (host,port) => typeof host==='string' && Number.isInteger(port) ? [{host:host.toLowerCase(),port}] : [];
const maximumBackups = 20;

function backupList(entries, hasMore = false) {
  return {state:'available',items:entries.sort((a,b)=>(b.createdAt??'').localeCompare(a.createdAt??''))
    .slice(0,maximumBackups),truncated:hasMore || entries.length>maximumBackups};
}

function publicFailure(error) {
  if (error instanceof TeamError) return error;
  if (['AccessDenied','AccessDeniedException','UnauthorizedOperation','ExpiredToken','CredentialsProviderError'].includes(error.name)) {
    return new TeamError(424,'The AWS database inventory role could not read this resource.');
  }
  if (error.name === 'DBInstanceNotFoundFault' || error.name === 'DBInstanceNotFound') {
    return new TeamError(424,'The registered RDS instance is missing or inaccessible.');
  }
  if (/^Throttl|^TooManyRequests/.test(error.name ?? '')) return new TeamError(503,'Database provider rate limited the read.');
  return new TeamError(502,'The database provider could not complete the read.');
}

async function readBackups(read, signal) {
  try { return await read(); }
  catch(error) {
    signal.throwIfAborted();
    const failure = publicFailure(error);
    return {state:'unavailable',reason:failure.message};
  }
}

export function rdsInventorySession({roleArn,region,externalId}) {
  return {RoleArn:roleArn,ExternalId:externalId,RoleSessionName:'opsdeck-rds-inventory',DurationSeconds:900,
    Policy:JSON.stringify({Version:'2012-10-17',Statement:[{Effect:'Allow',
      Action:['rds:DescribeDBInstances','rds:DescribeDBSnapshots'],Resource:'*',
      Condition:{StringEquals:{'aws:RequestedRegion':region}}}]})};
}

export async function readRdsDatabase(target, client, signal) {
  const account = target.roleArn.split(':')[4];
  const prefix = 'arn:aws:rds:'+target.region+':'+account+':';
  const options = {abortSignal:signal};
  const result = await client.send(new DescribeDBInstancesCommand({DBInstanceIdentifier:target.instanceIdentifier}),options);
  const instance = result.DBInstances?.[0];
  if (result.DBInstances?.length !== 1 || instance.DbiResourceId !== target.resourceId ||
      instance.DBInstanceArn !== prefix+'db:'+target.instanceIdentifier || instance.Engine !== 'postgres') {
    throw new TeamError(424,'The RDS instance identity or engine differs from the registration.');
  }
  const backups = await readBackups(async () => {
    let marker;
    const seen = new Set(), snapshots = new Map();
    for (let page=0; page<3; page++) {
      const result = await client.send(new DescribeDBSnapshotsCommand({DbiResourceId:target.resourceId,
        IncludeShared:false,IncludePublic:false,MaxRecords:50,Marker:marker}),options);
      if (!Array.isArray(result.DBSnapshots)) {
        if (result.DBSnapshots === undefined && !result.Marker) return backupList([...snapshots.values()]);
        throw new Error();
      }
      for (const item of result.DBSnapshots) {
        if (item.DbiResourceId!==target.resourceId || !item.DBSnapshotArn?.startsWith(prefix+'snapshot:') ||
            !['automated','manual'].includes(item.SnapshotType)) continue;
        snapshots.set(item.DBSnapshotArn,{id:text(item.DBSnapshotIdentifier),createdAt:iso(item.SnapshotCreateTime),
          status:text(item.Status),kind:item.SnapshotType,size:number(item.AllocatedStorage),sizeUnit:'GiB'});
      }
      marker = result.Marker;
      if (!marker || seen.has(marker)) break;
      seen.add(marker);
    }
    return backupList([...snapshots.values()],Boolean(marker));
  },signal);
  return {name:text(instance.DBInstanceIdentifier),region:target.region,status:text(instance.DBInstanceStatus),
    version:text(instance.EngineVersion),plan:text(instance.DBInstanceClass),storage:number(instance.AllocatedStorage),storageUnit:'GiB',
    topology:instance.MultiAZ?'Multi-AZ':'Single-AZ',maintenance:text(instance.PreferredMaintenanceWindow),
    retentionDays:number(instance.BackupRetentionPeriod),latestRestorableAt:iso(instance.LatestRestorableTime),backups,
    endpoints:endpoint(instance.Endpoint?.Address,instance.Endpoint?.Port)};
}

async function rdsDatabase(target, signal) {
  const config = {region:target.region,maxAttempts:2,requestHandler:{connectionTimeout:1500,requestTimeout:4500,throwOnRequestTimeout:true}};
  const credentials = fromTemporaryCredentials({clientConfig:config,params:rdsInventorySession(target)});
  const client = new RDSClient({...config,credentials});
  try { return await readRdsDatabase(target,client,signal); }
  catch(error) { throw publicFailure(error); }
  finally { client.destroy(); }
}

async function readJson(response) {
  const maxBytes = 1024*1024;
  const reader = response.body?.getReader();
  if (!reader) throw new Error();
  const chunks = [];
  let bytes = 0;
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      bytes += value.length;
      if (bytes>maxBytes) throw new Error();
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    await reader.cancel().catch(()=>{});
    reader.releaseLock();
  }
}

export async function readDigitalOceanDatabase(target, token, signal, fetcher = fetch) {
  const path = '/v2/databases/'+encodeURIComponent(target.resourceId);
  async function get(resource) {
    const response = await fetcher('https://api.digitalocean.com'+resource,{method:'GET',redirect:'error',signal,
      headers:{Authorization:'Bearer '+token,Accept:'application/json'}});
    if (!response.ok) {
      await response.body?.cancel().catch(()=>{});
      if ([401,403,404].includes(response.status)) throw new TeamError(424,'The DigitalOcean database or read permission is unavailable.');
      if (response.status===429) throw new TeamError(503,'DigitalOcean rate limited this read.');
      throw new Error();
    }
    return readJson(response);
  }
  const {database} = await get(path);
  if (database?.id !== target.resourceId || database.engine !== (target.engine==='postgresql'?'pg':'mongodb')) {
    throw new TeamError(424,'The DigitalOcean database identity or engine differs from the registration.');
  }
  const backups = target.engine==='postgresql' ? await readBackups(async () => {
    const result = await get(path+'/backups');
    if (!Array.isArray(result.backups)) throw new Error();
    return backupList(result.backups.filter(item=>item && iso(item.created_at)).map(item=>({
      id:null,createdAt:iso(item.created_at),status:null,kind:null,size:number(item.size_gigabytes),sizeUnit:'GB'})));
  },signal) : {state:'not-supported'};
  const nodes = number(database.num_nodes);
  const {day,hour} = database.maintenance_window ?? {};
  return {name:text(database.name),region:text(database.region),status:text(database.status),version:text(database.version),
    plan:text(database.size),storage:number(database.storage_size_mib),storageUnit:'MiB',
    topology:nodes===null?null:nodes===1?'1 node':nodes+' nodes',
    maintenance:text(day)&&text(hour)?day+' '+hour:null,retentionDays:null,latestRestorableAt:null,backups,
    endpoints:[...endpoint(database.connection?.host,database.connection?.port),
      ...endpoint(database.private_connection?.host,database.private_connection?.port)]};
}

async function digitalOceanDatabase(target,signal) {
  let file,token;
  try {
    file = await open(target.tokenFile,'r');
    const buffer = Buffer.alloc(1025);
    const {bytesRead} = await file.read(buffer);
    token = buffer.subarray(0,bytesRead).toString('utf8').trim();
    if (bytesRead>1024 || !/^[A-Za-z0-9_-]{20,512}$/.test(token)) throw new Error();
  } catch {
    throw new TeamError(424,'The DigitalOcean database read token is unavailable.');
  } finally { await file?.close(); }
  try { return await readDigitalOceanDatabase(target,token,signal); }
  catch(error) { throw publicFailure(error); }
}

export const managedDatabaseProviders = {rds:rdsDatabase,digitalocean:digitalOceanDatabase};
