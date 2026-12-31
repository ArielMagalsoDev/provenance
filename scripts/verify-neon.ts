import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {database} from '../lib/database'
import {retrieve} from '../lib/retrieve'
import {embedQuery} from '../lib/embed'
import {checkRateLimit,getCachedResponse,setCachedResponse,deleteCachedResponse,getTodaySpend,adjustSpend} from '../lib/limit'
import cases from '../evals/cases.json'
async function main(){
 const id=randomUUID()
 const db=database()
 const {data,count,error}=await db.from('passages').select('id',{count:'exact',head:true})
 assert.equal(error,null);assert.equal(count,52)
 const text='The 4th floor kiosk guest badge PIN can be reset by holding the front-desk override key for 3 seconds, then re-entering the visitor’s phone number.'
 const embedding=await embedQuery(text)
 assert.equal(embedding.length,384);assert.strictEqual(await embedQuery(text),embedding)
 const fixture={id:'learned-fixture-01',source_file:'Test',heading:'Test',content:text,embedding,token_count:42,workspace_id:id,origin:'learned'}
 const saved=await db.from('passages').insert(fixture)
 assert.equal(saved.error,null)
 try{
 assert.equal((await retrieve(text,1,{id,includeShared:false})).passages[0].id,fixture.id)
 assert.equal((await retrieve(text,1,{id:randomUUID(),includeShared:false})).passages.length,0)
 assert.equal((await db.from('passages').select('id').eq('id',fixture.id)).data.length,0)
 assert.ok(await checkRateLimit(id))
 assert.ok(Number.isFinite(await getTodaySpend()));assert.ok(Number.isFinite(await adjustSpend(0)))
 assert.equal(await getCachedResponse(id),null)
 await setCachedResponse(id,{outcome:'refused'} as any)
 assert.equal((await getCachedResponse(id))?.outcome,'refused')
 await deleteCachedResponse(id)
 let n=0,hits=0
 for(const test of cases){
 const rows=(await retrieve(test.question,4,test.workspace?{id,includeShared:false}:undefined)).passages
 assert.ok(rows.length)
 const gold=test.expect.expectCitesAnyOf
 if(gold?.length){n++;if(rows.some(r=>gold.includes(r.id))) hits++;else console.log('retrieval miss',test.id)}
 }
 console.log({queries:cases.length,expectedEvidence:n,top4Hits:hits})
 }finally{assert.equal((await db.from('passages').delete().eq('workspace_id',id)).count,1)}
}
main().catch(e=>{console.error(e.message);process.exitCode=1})
