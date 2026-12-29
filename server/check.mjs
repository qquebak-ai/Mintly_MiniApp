import {spawn} from "node:child_process"
import assert from "node:assert/strict"
import {once} from "node:events"
import {randomInt} from "node:crypto"
const port=randomInt(40000,49000)
const origin="http://127.0.0.1:"+port
const child=spawn(process.execPath,["server/index.mjs"],{env:{PORT:String(port),HOST:"127.0.0.1",RENDER_EXTERNAL_URL:origin,LIVE_WATCH:"0",LIMIT_ORDERS:"0",TRADING_GUARD:"0",LAUNCH_STREAM:"0"},stdio:["ignore","pipe","inherit"]})
try{
  await once(child.stdout,"data",{signal:AbortSignal.timeout(10000)})
  const request=(path,opts={})=>fetch(origin+path,{signal:AbortSignal.timeout(5000),...opts})
  assert.equal((await (await request("/health")).json()).ok,true)
  const page=await request("/app",{headers:{Origin:origin}})
  assert.equal(page.headers.get("access-control-allow-origin"),origin)
  assert.equal(page.headers.get("x-content-type-options"),"nosniff")
  assert.match(await page.text(),/id="root"/)
  assert.equal((await request("/assets/missing.js")).status,404)
  const post=body=>request("/api/solana?action=devnet-send",{method:"POST",headers:{"Content-Type":"application/json"},body})
  assert.equal((await post("{")).status,400)
  assert.equal((await post(" ".repeat(1048577))).status,413)
  assert.equal((await post("{}")).status,403)
  assert.equal((await request("/api/solana?action=devnet-status")).status,403)
  assert.equal((await request("/health")).status,200)
}finally{child.kill()}
process.env.SOLANA_RPC="https://api.devnet.solana.com"
const {default:handler}=await import("../api/solana.js")
const invalid = await handler({method:"GET",query:{action:"devnet-status",signature:"1".repeat(88)}},
  {setHeader(){},status(code){assert.equal(code,400);return this},json(x){return x}})
assert.equal(invalid.error,"bad_request")
for(const [receipt,state] of [[null,"pending"],[{confirmationStatus:"processed"},"pending"],[{confirmationStatus:"confirmed"},"confirmed"],[{confirmationStatus:"finalized",err:{} },"failed"]]){
 global.fetch=async()=>Response.json({result:{value:[receipt]}})
 const response=await handler({method:"GET",query:{action:"devnet-status",signature:"1".repeat(64)}},{setHeader(){},status(code){assert.equal(code,200);return this},json(x){return x}})
 assert.equal(response.state,state)
}
console.log("HTTP and Devnet receipt checks passed")
