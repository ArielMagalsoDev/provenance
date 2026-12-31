import {Client} from '@neondatabase/serverless'
import {readFileSync,readdirSync} from 'node:fs'
import {createHash} from 'node:crypto'
const db=new Client({connectionString:process.env.DATABASE_URL})
await db.connect()
try{
 await db.query('begin')
 await db.query("select pg_advisory_xact_lock(4265823)")
 await db.query('create table if not exists provenance_migrations(name text primary key, checksum text not null, applied_at timestamptz default now())')
 for(const name of readdirSync('database').filter(n=>n.endsWith('.sql')).sort()){
 const sql=readFileSync('database/'+name,'utf8').replaceAll('\r\n','\n')
 const sum=createHash('sha256').update(sql).digest('hex')
 const prev=(await db.query('select checksum from provenance_migrations where name=$1',[name])).rows[0]
 if(prev){if(prev.checksum!==sum)throw Error('Migration changed: '+name);continue}
 await db.query(sql)
 await db.query('insert into provenance_migrations(name,checksum) values ($1,$2)',[name,sum])
 console.log('Applied',name)
 }
 await db.query('commit')
 console.log('Migrations current')
}finally{await db.end()}
