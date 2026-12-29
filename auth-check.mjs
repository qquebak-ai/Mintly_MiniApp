import {createHmac} from 'node:crypto'
import assert from 'node:assert/strict'
Object.assign(process.env,{TELEGRAM_BOT_TOKEN:'test-only',SUPABASE_URL:'https://mock.invalid',SUPABASE_SERVICE_ROLE_KEY:'fake'})
let profile,created=0
const user={id:'11111111-2222-4333-8444-555555555555',user_metadata:{telegram_id:1000001},email:'demo@example.invalid'}
global.fetch=async (url,opts={})=>{
 let path=new URL(url).pathname, val=[]
 if(path.endsWith('/admin/users')){created++;val=user}
 if(path.endsWith('/generate_link'))val={...user,hashed_token:'fake-link'}
 if(path.endsWith('/profiles')&&opts.method==='POST')profile=JSON.parse(opts.body)
 return Response.json(val)
}
const {default:handler}=await import('./api/telegram-auth.js')
const params=new URLSearchParams({auth_date:String(Math.floor(Date.now()/1000)),user:JSON.stringify({id:1000001})})
params.set('hash',createHmac('sha256',createHmac('sha256','WebAppData').update('test-only').digest()).update([...params].map(x=>x.join('=')).join('\n')).digest('hex'))
const call=async body=>{let code;await handler({headers:{},query:{},method:'POST',body:{initData:String(params),...body}},{status(s){code=s;return this},setHeader(){},json(x){console.log(code,x.error||Object.keys(x))}});return code}
assert.equal(await call({probe:true}),200)
assert.equal(await call({}),400)
assert.equal(created,0)
assert.equal(await call({nickname:'OrbitTest'}),200)
assert.equal(profile.nickname,'OrbitTest')
assert.equal(created,1)
console.log('registration OK')
