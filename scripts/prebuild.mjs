if(process.env.VERCEL_ENV==='production'){
 await import('./migrate.mjs')
 await import('./usage.mjs')
}
