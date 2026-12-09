import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { appOrigin, ConfigurationError, openDatabase, openVault, setting } from './runtime.mjs';
import { connectIdentity } from './oidc.mjs';
import { createStore } from './store.mjs';
import { createTeamHandler } from './http.mjs';
import pg from 'pg';
import { loadTargetRegistry } from './target-registry.mjs';
import { startMonitoring } from './monitoring.mjs';
import { startAwsMonitoring } from './aws-monitoring.mjs';
import { startAlertDelivery } from './alert-delivery.mjs';

async function startupCheck(message, check) {
  try {
    return await check();
  } catch (error) {
    if (error instanceof ConfigurationError) throw error;
    throw new ConfigurationError(message);
  }
}

async function start() {
  const { origin, secure } = appOrigin();
  const pool = await startupCheck('Check OPSDECK_DATABASE_URL and its password configuration.',openDatabase);
  pool.on('error', () => process.stderr.write('OpsDeck lost an idle database connection.\n'));
  const store = createStore(pool);
  const authMethod = process.env.OPSDECK_OIDC_CLIENT_AUTH || 'client_secret_basic';
  if (!['client_secret_basic','client_secret_post'].includes(authMethod)) {
    throw new ConfigurationError('Unsupported OPSDECK_OIDC_CLIENT_AUTH.');
  }
  const identity = {
    issuer:await setting('OPSDECK_OIDC_ISSUER'), clientId:await setting('OPSDECK_OIDC_CLIENT_ID'),
    clientSecret:await setting('OPSDECK_OIDC_CLIENT_SECRET'), callback:origin + '/auth/callback', authMethod
  };
  const bootstrapSubject = await setting('OPSDECK_BOOTSTRAP_SUBJECT',false);
  const vault = await startupCheck('Invalid OPSDECK_ENCRYPTION_KEYS. Check the keyring JSON and active key.',openVault);
  const controlDatabase = new pg.Client(pool.options).connectionParameters;
  const registry = await startupCheck('Check OPSDECK_TARGET_REGISTRY and its mounted files.',async () =>
    loadTargetRegistry(await setting('OPSDECK_TARGET_REGISTRY',false),controlDatabase));
  const ready = await startupCheck(
    'PostgreSQL readiness check failed. Check database connectivity, credentials, permissions, and migration.',
    () => store.ready()
  );
  if (!ready) throw new ConfigurationError('Database schema or runtime grants are incomplete. Run node team/admin.mjs check-db.');
  const oidc = await startupCheck(
    'OIDC discovery failed. Check OPSDECK_OIDC_ISSUER and HTTPS connectivity from the container.',
    () => connectIdentity(identity)
  );
  const handler = createTeamHandler({
    origin,secure,bootstrapSubject,oidc,store,vault,registry,controlDatabase,
    onError:() => process.stderr.write('An OpsDeck team request failed.\n')
  });
  const server = createServer({ requestTimeout:30000,headersTimeout:10000 },async (incoming,outgoing) => {
    try {
      if (!incoming.url?.startsWith('/') || incoming.url.startsWith('//') || incoming.url.includes('\\')) {
        outgoing.writeHead(400).end();
        return;
      }
      const url = new URL(origin + incoming.url);
      const method = incoming.method || 'GET';
      const body = ['GET','HEAD'].includes(method) ? undefined : Readable.toWeb(incoming);
      const controller = new AbortController();
      outgoing.once('close',() => { if (!outgoing.writableFinished) controller.abort(); });
      const request = new Request(url,{ method,headers:incoming.headers,body,duplex:body ? 'half' : undefined,signal:controller.signal });
      const result = await handler(request);
      for (const [name,value] of result.headers) {
        if (name !== 'set-cookie') outgoing.setHeader(name,value);
      }
      const cookies = result.headers.getSetCookie();
      if (cookies.length) outgoing.setHeader('Set-Cookie',cookies);
      outgoing.writeHead(result.status);
      if (result.body) await pipeline(Readable.fromWeb(result.body),outgoing);
      else outgoing.end();
    } catch {
      if (!outgoing.headersSent) outgoing.writeHead(500).end();
      else outgoing.destroy();
    }
  });
  const host = process.env.OPSDECK_HOST || '127.0.0.1';
  const port = Number(process.env.OPSDECK_PORT || 8000);
  let stopMonitoring;
  server.listen(port,host,() => {
    const report = () => process.stderr.write('OpsDeck could not complete a monitoring task.\n');
    const workers = [startMonitoring(pool,registry.monitors,report),startAwsMonitoring(pool,registry.monitors,report),
      startAlertDelivery(pool,registry.monitors,report)];
    stopMonitoring = () => Promise.all(workers.map(stop=>stop()));
    process.stdout.write('OpsDeck team server listening.\n');
  });
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,() => {
    const stopped = stopMonitoring?.();
    server.close(async () => {
      await stopped;
      await pool.end();
    });
  });
}

start().catch(error => {
  const diagnostic = error instanceof ConfigurationError ? error.message : 'Unexpected server initialization error.';
  process.stderr.write('OpsDeck startup failed. ' + diagnostic + '\n');
  process.exit(1);
});
