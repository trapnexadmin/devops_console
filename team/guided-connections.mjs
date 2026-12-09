import { createHash, X509Certificate } from 'node:crypto';
import { resolve4, Resolver } from 'node:dns/promises';
import { isIP, Socket } from 'node:net';
import { isPublicIPv4 } from './endpoint-check.mjs';
import { TeamError } from './errors.mjs';
import { awsRole, loadTargetRegistry } from './target-registry.mjs';

const environments = ['development','staging','production'];
const dnsHost = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]+$/;
const digitalOceanSuffix = '.db.ondigitalocean.com';
const atlasSuffix = '.mongodb.net';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const labelIsValid = value => typeof value === 'string' && value.trim() && value.length <= 100 && !/[\x00-\x1f\x7f]/.test(value);

export const awsSetupExternalId = workspace => 'opsdeck-guided-'+workspace;

export function guidedAwsTarget(workspace,input) {
  const {roleArn,region,environment,label} = input;
  if (!awsRole(input) || !labelIsValid(label) || !environments.includes(environment) ||
      Object.keys(input).some(key => !['roleArn','region','environment','label'].includes(key))) {
    throw new TeamError(400,'Enter an IAM role ARN, AWS region, label and environment.');
  }
  return {id:'guided-aws-'+hash([roleArn,region,environment]).slice(0,40),workspace,
    label:label.trim(),region,roleArn,environment,externalId:awsSetupExternalId(workspace)};
}

function providerHost(value,suffix) {
  return typeof value === 'string' && value.length <= 253 && dnsHost.test(value) && value.endsWith(suffix);
}

function atlasHost(value) {
  if (typeof value !== 'string') return undefined;
  const endpoint = value.trim().toLowerCase();
  if (!endpoint.startsWith('mongodb+srv://')) return endpoint;
  const uri = URL.parse(endpoint);
  if (!uri || uri.protocol !== 'mongodb+srv:' || !/^mongodb\+srv:\/\/[a-z\d.-]+(?:[/?]|$)/.test(endpoint) ||
      uri.username || uri.password || uri.port || uri.hash) return undefined;
  return uri.hostname;
}

function certificate(value) {
  if (value === undefined || value === '') return undefined;
  if (typeof value === 'string' && value.length <= 16384) {
    const pem = value.trim();
    if (/^-----BEGIN CERTIFICATE-----\s+[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----$/.test(pem)) {
      try { if (new X509Certificate(pem).ca) return pem; }
      catch { /* A malformed certificate receives the same message. */ }
    }
  }
  throw new TeamError(400,'Enter the DigitalOcean CA certificate in PEM format.');
}

export async function guidedDatabaseTarget(workspace,input,control) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TeamError(400,'Enter a database target.');
  const {provider,label,environment,database,username,objects} = input;
  const pg = provider === 'postgresql';
  if ((!pg && provider !== 'mongodb') || Object.keys(input).some(key =>
    !['provider','label','environment','database','username','objects','host',...(pg ? ['port','ca'] : [])].includes(key))) {
    throw new TeamError(400,'Choose DigitalOcean PostgreSQL or MongoDB Atlas.');
  }
  const host = pg ? (typeof input.host === 'string' ? input.host.trim().toLowerCase() : undefined) : atlasHost(input.host);
  if (!providerHost(host,pg ? digitalOceanSuffix : atlasSuffix)) {
    throw new TeamError(400,pg ? 'Enter a public DigitalOcean database hostname.' :
      'Enter an Atlas hostname or mongodb+srv URI without credentials.');
  }
  const port = pg ? input.port : 27017;
  if (pg && host === control?.host?.toLowerCase() && port === Number(control.port)) {
    throw new TeamError(400,'The OpsDeck control-plane endpoint cannot be enrolled.');
  }
  const id = 'guided-db-'+hash([provider,host,port,database,environment]).slice(0,40);
  const raw = {id,workspace,provider,label,environment,host,port,database,username,objects,
    ...(pg ? {} : {authSource:'admin'})};
  const ca = pg ? certificate(input.ca) : undefined;
  let target;
  try {
    const {targets} = await loadTargetRegistry(JSON.stringify({targets:[raw]}),control);
    target = targets.get(workspace+'/'+id);
  } catch {
    throw new TeamError(400,'Check the database name, port, label, environment and approved objects and fields.');
  }
  const {digest:unused,...settings} = target;
  const guided = {...settings,guided:true,...(ca ? {ca} : {})};
  return {...guided,digest:hash(guided)};
}

// Filter the DNS results passed to the actual socket. Revalidate each new connection,
// including sockets opened by MongoDB after SRV or replica-set discovery.
export function guidedLookup(suffix,resolve = resolve4) {
  return (host,options,done) => {
    const fail = () => done(new TeamError(424,'The provider hostname must resolve to public IPv4 addresses.'));
    if (!providerHost(host,suffix) || options.family === 6) return fail();
    void resolve(host).then(addresses => {
      if (!addresses.length || addresses.length > 32 || addresses.some(address => !isPublicIPv4(address))) return fail();
      if (options.all) return done(null,addresses.map(address => ({address,family:4})));
      done(null,addresses[0],4);
    },fail);
  };
}

export function guidedPostgresSocket() {
  const socket = new Socket();
  const lookup = guidedLookup(digitalOceanSuffix);
  socket.connect = (port,host) => {
    // Literal addresses bypass Node's lookup callback.
    if (isIP(host)) throw new TeamError(424,'The database requires a provider hostname.');
    return Socket.prototype.connect.call(socket,{port,host,lookup});
  };
  return socket;
}

export const guidedAtlasLookup = guidedLookup(atlasSuffix);

export async function atlasMembers(host,signal) {
  if (!providerHost(host,atlasSuffix)) throw new TeamError(424,'Invalid MongoDB Atlas hostname.');
  const resolver = new Resolver({timeout:2000,tries:2});
  const cancel = () => resolver.cancel();
  signal.throwIfAborted();
  signal.addEventListener('abort',cancel,{once:true});
  try {
    const records = (await resolver.resolveSrv('_mongodb._tcp.'+host)).map(record =>
      ({...record,name:record.name.toLowerCase().replace(/\.$/,'')}));
    const parent = host.split('.').slice(1).join('.');
    if (!records.length || records.length > 16 || records.some(record =>
      !providerHost(record.name,atlasSuffix) || !record.name.endsWith('.'+parent) ||
      ![27015,27016,27017].includes(record.port))) {
      throw new TeamError(424,'MongoDB Atlas returned unsupported SRV destinations.');
    }
    return records.sort((a,b) => a.priority-b.priority).map(({name,port}) => ({host:name,port}));
  } catch (error) {
    if (error instanceof TeamError) throw error;
    throw new TeamError(502,'MongoDB Atlas SRV lookup failed. Check the cluster hostname and DNS.');
  } finally {
    signal.removeEventListener('abort',cancel);
  }
}
