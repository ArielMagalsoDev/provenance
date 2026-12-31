import test from 'node:test';
import assert from 'node:assert/strict';
import 'tsx';
const {POST}=await import('../app/api/ask/route.ts');

test('database outage fails closed at the rate limit before paid work and emits a safe trace',async t=>{
  const env={DATABASE_URL:'postgres://test:unused@db.example.invalid/app',AGENTOPS_ENABLED:'true',AGENTOPS_ENDPOINT:'https://collector.example.invalid/v1/events',AGENTOPS_WRITE_KEY:'test-only'};
  const old={...process.env};
  Object.assign(process.env,env);
  t.after(()=>{for(const k in env) if(old[k]===undefined) delete process.env[k];else process.env[k]=old[k]});
  let attempts=0;
  const traces=[];
  const calls=[];
  const fake=async (url,options)=>{
    const host=new URL(url).hostname;
    calls.push(host);
    if(host==='collector.example.invalid'){
      traces.push(...JSON.parse(options.body));
      return Response.json(['accepted']);
    }
    if(host!=='api.example.invalid') throw Error('unexpected external request');
    attempts++;
    throw Object.assign(Error('PRIVATE-DATABASE-DETAIL'),{code:'ECONNREFUSED'});
  };
  t.mock.method(globalThis,'fetch',fake);
  const logs=[];
  t.mock.method(console,'error',(...args)=>logs.push(args.join(' ')));
  const response=await POST(new Request('https://example.invalid/api/ask',{method:'POST',body:JSON.stringify({question:'PRIVATE-QUESTION'})}));
  assert.equal(response.status,503);
  assert.equal(response.headers.get('retry-after'),'30');
  assert.equal(response.headers.get('cache-control'),'no-store');
  assert.deepEqual(await response.json(),{error:'temporarily_unavailable'});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(traces.length,1);
  assert.equal(traces[0].reason,'database_unavailable');
  assert.equal(traces[0].execution,'error');
  assert.ok(traces[0].spans.some(s=>s.name==='rate_limit'&&s.status==='error'));
  assert.doesNotMatch(JSON.stringify([logs,traces]),/PRIVATE-|postgres:\/\//);
  assert.deepEqual(calls,['api.example.invalid','api.example.invalid','collector.example.invalid']);
  assert.equal(attempts,2); // capacity sampler, then rate limiter. Never replay an ambiguous write.
});

test('distinguishes connection failures from SQL defects without exposing details',async()=>{
  const {DatabaseFailure}=await import('../lib/database.ts');
  const {opsCause}=await import('../lib/agentops.ts');
  for(const [code,expected] of [['08006','database_unavailable'],['57P03','database_unavailable'],['42P01','database_error']]){
    const failure=new DatabaseFailure({code,message:'PRIVATE-DETAIL'});
    assert.equal(opsCause(failure),expected);
    assert.doesNotMatch(failure.message,/PRIVATE/);
  }
});
