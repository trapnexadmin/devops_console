import { readFile } from 'node:fs/promises';
import { openDatabase,setting } from './runtime.mjs';
import { executeApproved } from './operation-executor.mjs';
const pool=await openDatabase();
try {
  const registry=JSON.parse(await setting('OPSDECK_TARGET_REGISTRY'));
  const binding=JSON.parse(await readFile(process.env.OPSDECK_EXECUTOR_BINDING_FILE,'utf8'));
  const receipt=await executeApproved(pool,process.argv[2],registry.operationGrants??[],binding);
  console.log(JSON.stringify({status:'submitted',reference:receipt}));
} catch {
  console.error('Dispatch incomplete. Check operation status and executor configuration.');
  process.exitCode=1;
} finally {await pool.end();}
