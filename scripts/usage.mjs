import {neon} from '@neondatabase/serverless'
const sql=neon(process.env.DATABASE_URL)
const [r]=await sql.query('select pg_database_size(current_database()) as bytes, (select count(*) from passages) as passages, (select count(*) from tickets) as tickets')
const pct=100*Number(r.bytes)/1073741824
console.log({...r,percentOfFreeStorage:pct.toFixed(2)})
if(pct>=80){console.warn('Neon storage above 80%');process.exitCode=1}

