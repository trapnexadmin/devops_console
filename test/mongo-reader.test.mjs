import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { BSON, MongoClient } from 'mongodb';
import { TeamError } from '../team/errors.mjs';
import { createMongoReader, mongoRead } from '../team/mongo-reader.mjs';
import { mongoSandbox } from './mongo-reader-sandbox.mjs';

const target = {id:'fixture',workspace:'team',provider:'mongodb',label:'Fixture',environment:'development',
  host:'mongo.example.test',port:27017,database:'observations',username:'reader',authSource:'admin',
  objects:[{name:'records',fields:['_id','name','value','note']}]};
const input = {object:'records'};
const asJSON = x => JSON.parse(JSON.stringify(x));
const status = code => e => e instanceof TeamError && e.status === code;
const authInfo = {
  authenticatedUsers:[{user:'reader',db:'admin'}],authenticatedUserRoles:[{role:'fixture',db:'observations'}],
  authenticatedUserPrivileges:[{resource:{db:'observations',collection:'records'},actions:['find','listIndexes']}]
};

function fixture({auth = authInfo,collections = [{name:'records',type:'collection'}],indexes = [],docs = [],onNext,commandError,
  resolveAtlas,hello} = {}) {
  const calls = [], cursors = [];
  let closed = 0;
  const cursor = (kind,items) => {
    let i = 0;
    const c = {kind,closed:false,reads:0,async hasNext() { return i < items.length; },
      async next() { c.reads++; if (kind === 'find') await onNext?.(i); return items[i++]; },
      async close() { c.closed = true; }};
    cursors.push(c);
    return c;
  };
  const read = createMongoReader((uri,options) => {
    calls.push({kind:'client',uri,options});
    return {async close() {closed++;}, db(name) {
      assert.equal(name,target.database);
      return {
        async command(command,options) {
          calls.push({kind:'command',command,options});
          if (commandError) throw commandError;
          if (command.hello) return hello(uri);
          return {authInfo:auth};
        },
        listCollections(filter,options) { calls.push({kind:'collections',filter,options}); return cursor('collections',collections); },
        collection(name) {
          calls.push({kind:'collection',name});
          return {
            listIndexes(options) { calls.push({kind:'indexes',options}); return cursor('indexes',indexes); },
            find(filter,options) { calls.push({kind:'find',filter,options}); return cursor('find',docs); }
          };
        }
      };
    }};
  },resolveAtlas);
  return {calls,cursors,read:(operation,body = {},options,t = target) => read(t,'fixture-password',operation,body,options),
    closed:() => closed};
}

test('guided Atlas reads select a primary from fresh SRV results and keep TLS verification',async () => {
  const first = {host:'first.fixture.mongodb.net',port:27017}, second = {host:'second.fixture.mongodb.net',port:27017};
  let primary = second.host, discoveries = 0;
  const f = fixture({resolveAtlas:async () => {
    discoveries++;
    return [first,second];
  },hello:uri => ({isWritablePrimary:new URL(uri).hostname === primary})});
  const atlas = {...target,host:'cluster.fixture.mongodb.net',guided:true};
  assert.deepEqual(await f.read('test',{},undefined,atlas),{ok:true});
  primary = first.host;
  await f.read('metadata',{},undefined,atlas);
  assert.equal(discoveries,2);
  const clients = f.calls.filter(entry=>entry.kind==='client');
  assert.deepEqual(clients.map(entry=>entry.uri),
    ['mongodb://first.fixture.mongodb.net:27017/','mongodb://second.fixture.mongodb.net:27017/',
      'mongodb://first.fixture.mongodb.net:27017/']);
  assert.ok(clients.every(({options})=>options.directConnection && options.tls && options.rejectUnauthorized &&
    typeof options.lookup === 'function'));
  assert.equal(f.closed(),3);
});

test('rejects non-find operations, unchecked namespaces, operators, destinations and excessive inputs before connecting',async () => {
  const f = fixture();
  for (const body of [
    {filter:{$expr:true}},{filter:{hidden:'x'}},{filter:{'value.part':'x'}},{filter:{name:{$regex:'x'}}},
    {filter:{$or:[{name:{$in:[{$where:'not permitted'}]}}]}},{filter:{name:{$numberLong:'9223372036854775808'}}},
    {projection:{value:{$slice:1}}},{projection:{hidden:0}},{projection:{name:1,value:0}},
    {sort:{name:2}},{sort:{hidden:1}},{page:0},{pageSize:1001},{page:10001,pageSize:2},
    {filter:JSON.parse('{"__proto__":{}}')},{aggregate:[]},{host:'example.test'},{uri:'mongodb://example.test'},
    {filter:{name:{$in:new Array(33).fill('x')}}}
  ]) await assert.rejects(f.read('query',{...input,...body}),status(400));
  await assert.rejects(f.read('query',{object:'elsewhere'}),status(403));
  await assert.rejects(f.read('query',{...input,filter:{name:'x'.repeat(8193)}}),status(413));
  let deep = {name:1};
  for (let i=0;i<8;i++) deep = {$and:[deep]};
  await assert.rejects(f.read('query',{...input,filter:deep}),status(413));
  for (const op of ['update','aggregate','command']) await assert.rejects(f.read(op),status(400));
  await assert.rejects(f.read('metadata',{object:'elsewhere'}),status(400));
  for (const limits of [{rows:1001},{bytes:5242881},{ms:30001},{ms:0},{rows:'5'}]) {
    await assert.rejects(f.read('query',input,{limits}),status(400));
  }
  for (const host of ['a,b','mongodb+srv://cluster','localhost/path','u@localhost','localhost?tls=false']) {
    await assert.rejects(f.read('query',input,{}, {...target,host}),status(424));
  }
  assert.equal(f.calls.length,0);
});

test('checks effective privileges and exact principal before touching collections on every operation',async () => {
  const privilege = (resource,actions) => ({resource,actions});
  for (const auth of [
    {...authInfo,authenticatedUserPrivileges:undefined},
    {...authInfo,authenticatedUsers:[{user:'reader',db:'wrong'}]},
    {...authInfo,authenticatedUserPrivileges:[]},
    {...authInfo,authenticatedUserPrivileges:[...authInfo.authenticatedUserPrivileges,privilege({db:'other',collection:''},['find'])]},
    {...authInfo,authenticatedUserPrivileges:[privilege({db:'observations',collection:''},['find','insert'])]},
    {...authInfo,authenticatedUserPrivileges:[privilege({cluster:true},['find'])]},
    {...authInfo,authenticatedUserPrivileges:[privilege({db:'observations',collection:'elsewhere'},['find'])]}
  ]) {
    const f = fixture({auth});
    for (const operation of ['test','metadata','query']) {
      await assert.rejects(f.read(operation,operation === 'query' ? input : {}),status(424));
    }
    assert.equal(f.calls.some(c => c.kind === 'collections'),false);
    assert.equal(f.closed(),3);
  }
  for (const collections of [[],[{name:'records',type:'view'}],[{name:'records',type:'timeseries'}]]) {
    const f = fixture({collections});
    await assert.rejects(f.read('query',input),status(424));
    assert.equal(f.calls.some(c => c.kind === 'find'),false);
  }
});

test('metadata filters namespace/index details, and enrollment probes a projected read without returning documents',async () => {
  const indexes = [{name:'_id_',key:{_id:1}},{name:'by_name',key:{name:1},unique:true},
    {name:'hidden_compound',key:{name:1,private:1}}, {name:'partial',key:{name:1},partialFilterExpression:{private:1}}];
  const f = fixture({indexes,docs:[{_id:'not returned'}]});
  const meta = await f.read('metadata');
  assert.deepEqual(meta.objects[0].fields,target.objects[0].fields.map(name => ({name,type:'BSON'})));
  assert.deepEqual(meta.objects[0].indexes,[{name:'_id_',fields:['_id'],unique:true},{name:'by_name',fields:['name'],unique:true}]);
  assert.deepEqual(f.calls.find(c => c.kind === 'collections').filter,{name:{$in:['records']}});
  assert.ok(f.calls.find(c => c.kind === 'collections').options.nameOnly);
  assert.deepEqual(await f.read('test'),{ok:true});
  const probe = f.calls.find(c => c.kind === 'find');
  assert.deepEqual(probe.options.projection,{_id:1});
  assert.equal(probe.options.limit,1);
  assert.equal(f.cursors.find(c => c.kind === 'find').reads,0);
  assert.ok(f.cursors.every(c => c.closed));
  await assert.rejects(f.read('metadata',{}, {limits:{bytes:150}}),status(413));
});

test('compiles a scoped filter, explicit projection and deterministic bounded sort; preserves BSON and missing vs null',async () => {
  const oid = new BSON.ObjectId('000000000000000000000001'), date = new Date('2001-02-03T04:05:06Z');
  const tree = {big:BSON.Long.fromString('9223372036854775807'),int:new BSON.Int32(7),double:new BSON.Double(7),
    decimal:BSON.Decimal128.fromString('2.750'),time:date,oid,rx:new BSON.BSONRegExp('hello','im'),
    binary:new BSON.Binary(Buffer.from([0,127,255])),stamp:new BSON.Timestamp({t:100,i:5}),list:[true,null]};
  const f = fixture({docs:[{_id:oid,value:tree,private:'OUTSIDE'},{value:null,note:null},{}]});
  const result = await f.read('query',{...input,filter:{$and:[{_id:{$in:[{$oid:oid.toHexString()}]}},
    {name:{$ne:'omitted'}},{value:{$gt:{$numberLong:'9007199254740993'}}}]},projection:{value:1,note:1},sort:{name:-1},
    page:2,pageSize:9},{limits:{rows:2,ms:2000}});
  const client = f.calls.find(c => c.kind === 'client');
  assert.equal(client.uri,'mongodb://mongo.example.test:27017/');
  assert.equal(client.options.tls,true);
  assert.equal(client.options.rejectUnauthorized,true);
  assert.equal(client.options.directConnection,true);
  assert.equal(client.options.authSource,'admin');
  assert.equal(client.options.mongodbLogComponentSeverities.command,'off');
  assert.equal(client.options.maxPoolSize,1);
  const {filter,options} = f.calls.find(c => c.kind === 'find');
  assert.ok(filter.$and[0]._id.$in[0].equals(oid));
  assert.equal(filter.$and[2].value.$gt.toString(),'9007199254740993');
  assert.deepEqual([...options.sort],[['name',-1],['_id',1]]);
  assert.deepEqual(options.projection,{value:1,note:1,_id:0});
  assert.equal(options.skip,2);
  assert.equal(options.limit,3);
  assert.ok(options.signal instanceof AbortSignal && options.maxTimeMS <= 2000);
  assert.equal(options.promoteValues,false);
  assert.deepEqual(result.columns,['value','note']);
  assert.deepEqual(asJSON(result.rows),[[BSON.EJSON.serialize(tree,{relaxed:false}),null],[null,null]]);
  assert.deepEqual(result.missing,{0:[1]});
  assert.equal(JSON.stringify(result).includes('OUTSIDE'),false);
  assert.equal(result.truncated,'rows');
  assert.equal(result.hasMore,true);
  assert.equal(result.pageSize,2);
  assert.equal(result.nextPage,3);
  assert.equal(f.cursors.find(c => c.kind === 'find').reads,2);
  assert.ok(f.cursors.every(c => c.closed));
  assert.equal(f.closed(),1);
});

test('never uses unapproved _id, cannot page without it, and does not claim another page at exact EOF',async () => {
  const f = fixture({docs:[{_id:'hidden',name:'ok'},{name:'end'}]});
  const scope = {...target,objects:[{name:'records',fields:['name','note']}]};
  const first = await f.read('query',{...input,projection:{note:0},pageSize:1},{},scope);
  const opts = f.calls.find(c => c.kind === 'find').options;
  assert.equal(opts.sort,undefined);
  assert.deepEqual(opts.projection,{name:1,_id:0});
  assert.deepEqual(first.rows,[['ok']]);
  assert.equal(first.truncated,'page');
  assert.equal(first.nextPage,null);
  await assert.rejects(f.read('query',{...input,page:2},{},scope),status(400));
  const last = await f.read('query',{...input,projection:{name:1},pageSize:2});
  assert.equal(last.truncated,null);
  assert.equal(last.hasMore,false);
});

test('charges escaped UTF-8, nested values, missing fields and the entire response envelope during iteration',async () => {
  const doc = {value:{'☃\n':['\0"☃'.repeat(12)]}};
  const f = fixture({docs:[doc,doc,doc,{value:new BSON.Binary(Buffer.alloc(1024*1024))}]});
  const result = await f.read('query',input,{limits:{bytes:600}});
  assert.equal(result.truncated,'bytes');
  assert.equal(result.hasMore,true);
  assert.equal(result.nextPage,null);
  assert.ok(result.rows.length > 0 && result.rows.length < 3);
  assert.ok(Buffer.byteLength(JSON.stringify({...result,elapsedMs:30000,checkedAt:new Date().toISOString(),
    correlationId:'x'.repeat(36)})) <= 600);
  assert.equal(f.cursors.find(c => c.kind === 'find').reads,result.rows.length+1);
  const blob = fixture({docs:[{value:new BSON.Binary(Buffer.alloc(100000))}]});
  const tooBig = await blob.read('query',input,{limits:{bytes:512}});
  assert.deepEqual(tooBig.rows,[]);
  assert.equal(tooBig.truncated,'bytes');
  await assert.rejects(f.read('query',input,{limits:{bytes:1}}),status(413));
});

test('cancellation and deadlines discard partial results, close cursors and sanitize driver diagnostics',async () => {
  const abort = new AbortController();
  const f = fixture({docs:[{name:'private'},{name:'private'}],onNext:() => abort.abort(new Error('private reason'))});
  await assert.rejects(f.read('query',input,{signal:abort.signal}),e => status(409)(e) && !e.message.includes('private'));
  assert.ok(f.cursors.every(c => c.closed));
  assert.equal(f.closed(),1);
  const deadline = fixture({docs:[{name:1}],onNext:() => sleep(50)});
  await assert.rejects(deadline.read('query',input,{limits:{ms:20}}),status(504));
  assert.ok(deadline.cursors.every(c => c.closed));
  const bad = fixture({commandError:new Error('fixture-password raw data')});
  await assert.rejects(bad.read('query',input),e => status(502)(e) && !/fixture-password|raw data/.test(e.message));
});

test('connected sandbox: verified TLS, scoped seed, engine denials and cancellation of an open cursor',
  {skip:process.env.OPSDECK_MONGO_SANDBOX !== '1' && 'Set OPSDECK_MONGO_SANDBOX=1 with local Docker available.',timeout:240000},async t => {
    const {admin,db,target:tgt,readerPassword,writerPassword,reader} = await mongoSandbox(t);
    const limits = {rows:1000,bytes:5*1024*1024,ms:5000};
    const read = (op,body,opts = {}) => mongoRead(tgt,readerPassword,op,body,{limits,...opts});
    try {
      const big = BSON.Long.fromString('9007199254740993');
      const docs = Array.from({length:32},(_,i) => ({_id:new BSON.ObjectId(i.toString(16).padStart(24,'0')),
        score:new BSON.Int32(1),details:{big,ratio:new BSON.Double(1),bin:new BSON.Binary(Buffer.from([0,255]))},
        ...(i ? {note:null} : {}),hidden:'not projected'}));
      await db.collection('records').insertMany(docs);
      await db.collection('outside').insertOne({fixture:true});
      await db.collection('records').createIndex({score:-1});
      await db.collection('records').createIndex({hidden:1});
      assert.deepEqual(await read('test',{}),{ok:true});
      const meta = await read('metadata',{});
      assert.deepEqual(meta.objects.map(o => o.name),['records']);
      assert.deepEqual(meta.objects[0].indexes.map(i => i.name).sort(),['_id_','score_-1']);
      const first = await read('query',{...input,sort:{score:-1},pageSize:1});
      assert.deepEqual(asJSON(first.rows[0]),[{$oid:docs[0]._id.toHexString()},{$numberInt:'1'},
        {big:{$numberLong:'9007199254740993'},ratio:{$numberDouble:'1.0'},bin:{$binary:{base64:'AP8=',subType:'00'}}},null]);
      assert.deepEqual(first.missing,{0:[3]});
      assert.equal(first.truncated,'page');
      const second = await read('query',{...input,sort:{score:-1},pageSize:1,page:2,projection:{note:1,_id:1}});
      assert.deepEqual(asJSON(second.rows),[[{$oid:docs[1]._id.toHexString()},null]]);
      assert.deepEqual(second.missing,{});
      const one = await read('query',{...input,filter:{_id:{$oid:docs[2]._id.toHexString()}},projection:{details:1}});
      assert.equal(one.rows.length,1);
      assert.equal(one.hasMore,false);
      assert.equal(one.rows[0][0].big.$numberLong,big.toString());
      await assert.rejects(read('query',{object:'outside'}),status(403));
      await assert.rejects(read('query',{...input,filter:{hidden:'x'}}),status(400));
      const native = await mongoRead({...tgt,username:'native_reader'},readerPassword,'test',{}, {limits});
      assert.deepEqual(native,{ok:true});
      await assert.rejects(mongoRead({...tgt,username:'fixture_writer'},writerPassword,'test',{}, {limits}),status(424));
      for (const wrong of [{...tgt,ca:undefined},{...tgt,host:'127.0.0.1'}]) {
        await assert.rejects(mongoRead(wrong,readerPassword,'test',{}, {limits:{ms:1200}}),
          e => e instanceof TeamError && [502,504].includes(e.status));
      }
      const scoped = reader();
      try {
        await assert.rejects(scoped.db('fixture').collection('records').insertOne({fixture:true}),e => e.code === 13);
        await assert.rejects(scoped.db('fixture').collection('outside').findOne({}),e => e.code === 13);
      } finally { await scoped.close(); }

      const control = admin.db('admin'), opened = async () => (await control.command({serverStatus:1})).metrics.cursor.open.total;
      const baseline = await opened();
      await control.command({configureFailPoint:'failCommand',mode:{times:1},data:{
        failCommands:['getMore'],appName:'OpsDeck-MongoDB-reader',blockConnection:true,blockTimeMS:600
      }});
      const abort = new AbortController();
      let nonzeroId = false, startedGetMore = false;
      const monitored = createMongoReader((uri,options) => {
        const client = new MongoClient(uri,{...options,monitorCommands:true});
        client.on('commandSucceeded',e => {
          if (e.commandName === 'find') nonzeroId = e.reply.cursor.id.toString() !== '0';
        });
        client.on('commandStarted',e => {
          if (e.commandName === 'getMore') { startedGetMore = true; setTimeout(() => abort.abort(),50); }
        });
        return client;
      });
      await assert.rejects(monitored(tgt,readerPassword,'query',{...input,pageSize:30},{limits,signal:abort.signal}),status(409));
      assert.ok(nonzeroId && startedGetMore,'aborted a real getMore on a non-exhausted server cursor');
      for (let i=0;i<40 && await opened() > baseline;i++) await sleep(100);
      assert.equal(await opened(),baseline,'no server cursor left open after cancellation');
    } finally { await admin.close(); }
  });
