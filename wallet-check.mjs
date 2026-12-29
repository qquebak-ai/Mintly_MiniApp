import {unlinkSync} from "node:fs"
const file="./.phantom-test-"+process.pid+".mjs"
import {buildSync} from "esbuild"
import assert from "node:assert/strict"
buildSync({entryPoints:["src/phantom.js"],platform:"node",bundle:true,format:"esm",outfile:file,packages:"external",define:{"import.meta.env.VITE_SOLANA_CLUSTER":'"devnet"',"import.meta.env.VITE_API_BASE":'""'}})
let link
global.window={location:{origin:"https://mintly-miniapp.onrender.com"},Telegram:{WebApp:{openLink:u=>link=new URL(u)}}}
global.fetch=async()=>Response.json({ready:true,params:{errorCode:4001,errorMessage:"Rejected"}})
process.on('exit',()=>unlinkSync(file))
const p=await import(file)
await assert.rejects(p.подключить(),/Rejected/)
assert.equal(link.searchParams.get("cluster"),"devnet")
assert.equal(p.сохранённаяСессия(),null)
console.log("Phantom cancellation OK")
