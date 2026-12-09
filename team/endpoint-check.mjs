import { Resolver } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIPv4 } from 'node:net';

const nonPublic = new BlockList();
for (const [network,prefix] of [
  ['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],
  ['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],['192.168.0.0',16],
  ['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]
]) nonPublic.addSubnet(network,prefix,'ipv4');

export const isPublicIPv4 = address => isIPv4(address) && !nonPublic.check(address);

async function resolvePublicAddress(hostname,signal) {
  const resolver = new Resolver({timeout:1500,tries:2});
  const cancel = () => resolver.cancel();
  signal.addEventListener('abort',cancel,{once:true});
  try {
    signal.throwIfAborted();
    return await resolver.resolve4(hostname);
  } finally {
    signal.removeEventListener('abort',cancel);
  }
}

function readStatus(target,address,signal,request) {
  return new Promise((resolve,reject) => {
    const query = request({
      hostname:target.hostname,servername:target.hostname,port:443,path:target.path,method:'GET',
      // Connect to the address we checked while retaining the registered hostname for HTTP and TLS.
      family:4,lookup:(_host,_options,done) => done(null,address,4),agent:false,
      rejectUnauthorized:true,maxHeaderSize:8192,signal,headers:{Accept:'*/*'}
    },response => {
      response.once('error',reject);
      resolve(response.statusCode);
      response.destroy();
    });
    query.on('error',reject);
    query.end();
  });
}

export async function checkEndpoint(target,stop, {resolve = resolvePublicAddress,request = httpsRequest} = {}) {
  const start = performance.now();
  const deadline = AbortSignal.timeout(target.timeoutMs);
  const signal = AbortSignal.any([deadline,stop]);
  const observation = (result,httpStatus = null) => ({
    result,httpStatus,latencyMs:Math.round(performance.now() - start)
  });
  let resolving = true;
  try {
    signal.throwIfAborted();
    const addresses = await resolve(target.hostname,signal);
    if (!addresses.length || addresses.length > 16 || addresses.some(ip => !isPublicIPv4(ip))) {
      return observation('destination');
    }
    resolving = false;
    const code = await readStatus(target,addresses[0],signal,request);
    if (!Number.isInteger(code) || code < 100 || code > 599) return observation('connection');
    return observation(code >= 200 && code < 300 ? 'ok' : 'http',code);
  } catch (error) {
    if (stop.aborted) return null;
    if (deadline.aborted) return observation('timeout');
    if (resolving) return observation('dns');
    const tlsError = /^(?:ERR_TLS_|ERR_SSL_|CERT_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_)/.test(error?.code ?? '');
    return observation(tlsError ? 'tls' : 'connection');
  }
}
