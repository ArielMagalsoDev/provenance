import {Tokenizer} from '@huggingface/tokenizers'
import * as ort from 'onnxruntime-web'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
export type EmbedError={ok:false;error:string;stage:'embed'}
const model=(s:string)=>join(process.cwd(),'models',s)
let instance:Promise<ort.InferenceSession>|undefined
let tokenizer:Tokenizer|undefined
const cache=new Map<string,Promise<number[]>>()
let tail:Promise<unknown>=Promise.resolve()
async function encode(text:string){
 ort.env.wasm.numThreads=1
 tokenizer??=new Tokenizer(JSON.parse(readFileSync(model('tokenizer.json'),'utf8')),JSON.parse(readFileSync(model('tokenizer_config.json'),'utf8')))
 const ids=tokenizer.encode(text).ids
 if(ids.length>512)ids.splice(511,ids.length-512)
 const tensor=(a:number[])=>new ort.Tensor('int64',BigInt64Array.from(a.map(BigInt)),[1,a.length])
 instance??=ort.InferenceSession.create(model('model_quantized.onnx'),{executionProviders:['wasm']}).catch(e=>{instance=undefined;throw e})
 const out=await (await instance).run({input_ids:tensor(ids),attention_mask:tensor(ids.map(()=>1)),token_type_ids:tensor(ids.map(()=>0))})
 const data=out.last_hidden_state.data as Float32Array
 if(data.length!==ids.length*384)throw Error('Unexpected embedding shape')
 const v=Array(384).fill(0) as number[]
 for(let i=0;i<data.length;i++)v[i%384]+=data[i]
 const norm=Math.hypot(...v)
 if(!Number.isFinite(norm)||!norm)throw Error('Invalid embedding')
 return v.map(n=>n/norm)
}
export function embedQuery(text:string){
 const key=createHash('sha256').update(text).digest('hex')
 const hit=cache.get(key);if(hit)return hit
 const job=tail.then(()=>encode(text))
 tail=job.catch(()=>cache.delete(key))
 if(cache.size>=256)cache.delete(cache.keys().next().value!)
 cache.set(key,job)
 return job
}
export function embedTexts(texts:string[]){return Promise.all(texts.map(embedQuery))}

