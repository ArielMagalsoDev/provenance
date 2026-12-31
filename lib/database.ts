import { neon } from '@neondatabase/serverless'
type Row=Record<string,unknown>
const tables=['tickets','passages','response_cache','audit_events'] as const
type Table=typeof tables[number]
function sql(){const url=process.env.DATABASE_URL;if(!url)throw Error('DATABASE_URL is missing');return neon(url)}
function name(s:string){if(!/^[a-z_]+$/.test(s))throw Error('Invalid column');return '"'+s+'"'}
const value=(v:unknown)=>v!=null&&typeof v==='object'?JSON.stringify(v):v??null
// Do not pass driver messages, SQL, connection strings or parameters to callers.
export class DatabaseFailure extends Error {
  readonly unavailable: boolean
  constructor(driver: unknown, readonly beforeModel = false) {
    super('Database request failed')
    this.name = 'DatabaseFailure'
    const e = driver as {code?:string;sourceError?:unknown;name?:string}
    this.unavailable = Boolean(
      /^(08[A-Z0-9]{3}|53[A-Z0-9]{3}|57P0[123]|ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN)$/.test(e?.code ?? '') ||
      (e?.name === 'NeonDbError' && e.sourceError)
    )
  }
}
type Result={data:any;count:number|null;error:null|DatabaseFailure}
const failed=(e:unknown,beforeModel=false):Result=>({data:null,count:null,error:new DatabaseFailure(e,beforeModel)})
class Query implements PromiseLike<Result>{
 private args:unknown[]=[]
 private filters:string[]=[]
 private fields='*'
 private sort=''
 private cap=''
 private countOnly=false
 private single=false
 private changes=''
 private action='read'
 constructor(private table:Table){}
 private param(v:unknown){this.args.push(value(v));return '$'+this.args.length}
 select(cols:string,opts?:{count:string,head:boolean}){this.fields=cols==='*'?'*':cols.split(',').map(c=>name(c.trim())).join(',');this.countOnly=!!opts?.head;return this}
 eq(k:string,v:unknown){this.filters.push(name(k)+'='+this.param(v));return this}
 gt(k:string,v:unknown){this.filters.push(name(k)+'>'+this.param(v));return this}
 is(k:string,_:null){this.filters.push(name(k)+' IS NULL');return this}
 workspace(id:string|null){this.filters.push('(workspace_id is null or workspace_id='+this.param(id)+'::uuid)');return this}
 limit(n:number){this.cap=' limit '+this.param(n);return this}
 order(k:string,o?:{ascending:boolean}){this.sort=' order by '+name(k)+(o?.ascending===false?' desc':' asc');return this}
 maybeSingle(){this.single=true;return this}
 delete(_?:{count:string}){this.action='delete';return this}
 update(row:Row){this.action='update';this.changes=Object.entries(row).map(([k,v])=>name(k)+'='+this.param(v)).join(',');return this}
 insert(rows:Row|Row[]){return this.upsert(rows)}
 upsert(input:Row|Row[],opts?:{onConflict:string}){
 const rows=Array.isArray(input)?input:[input];if(!rows.length)throw Error('No rows')
 const keys=Object.keys(rows[0])
 this.action='insert'
 this.changes='('+keys.map(name).join(',')+') values '+rows.map(row=>'('+keys.map(k=>this.param(row[k])).join(',')+')').join(',')
 if(opts)this.changes+=' on conflict ('+name(opts.onConflict)+') do update set '+keys.filter(k=>k!==opts.onConflict).map(k=>name(k)+'=excluded.'+name(k)).join(',')
 return this
 }
 private async run():Promise<Result>{
 try{
 if(this.action==='read'&&this.table==='passages'&&!this.filters.some(x=>x.includes('"workspace_id"')))this.is('workspace_id',null)
 if(['delete','update'].includes(this.action)&&!this.filters.length)throw Error('Missing filter')
 const table=name(this.table)
 const verb=this.action==='insert'?'insert into '+table+this.changes:this.action==='update'?'update '+table+' set '+this.changes:this.action==='delete'?'delete from '+table:'select '+(this.countOnly?'count(*)::int as n':this.fields)+' from '+table
 const q=verb+(this.filters.length?' where '+this.filters.join(' and '):'')+this.sort+this.cap+(this.action==='delete'?' returning 1':'')
 const rows=await sql().query(q,this.args)
 if(this.single&&rows.length>1)throw Error('Expected at most one row')
 return {data:this.single?rows[0]??null:rows,count:this.countOnly?Number(rows[0].n):rows.length,error:null}
 }catch(e){return failed(e)}
 }
 then<A=Result,B=never>(accept?:((r:Result)=>A|PromiseLike<A>)|null,reject?:((e:unknown)=>B|PromiseLike<B>)|null){return this.run().then(accept,reject)}
}
const calls={record_capacity:[],check_rate_limit:['p_key','p_limit','p_window_minutes'],match_passages:['query_embedding','match_count','p_workspace','p_include_shared','p_ttl_minutes'],get_today_spend:[],increment_spend:['p_amount'],get_cached_response:['p_hash','p_ttl_minutes']}
export function database(){return {from:(table:Table)=>new Query(table),async rpc(fn:keyof typeof calls,p:Row={}):Promise<Result>{
 try{
 const args=calls[fn].map(k=>value(p[k]))
 const rows=await sql().query('select * from '+name(fn)+'('+args.map((_,i)=>'$'+(i+1)).join(',')+')',args)
 return {data:fn==='match_passages'?rows:rows[0]?.[fn]??null,error:null,count:rows.length}
 }catch(e){return failed(e,fn==='check_rate_limit'||fn==='get_cached_response')}
}}}

