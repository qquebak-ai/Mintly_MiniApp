import {randomBytes} from "node:crypto"
import {strict as assert} from "node:assert"
import {Keypair} from "@solana/web3.js"
import {WalletContractV4} from "@ton/ton"
import {HDNodeWallet} from "ethers"
import nacl from "tweetnacl"
import {фразаПользователя,ключПути,ПУТЬ_SOLANA,ПУТЬ_TON} from "./api/_seed.js"
import {ПУТЬ_EVM} from "./api/wallet-evm.js"
const key=randomBytes(32)
const keys={текущий:key,метка:"test",набор:new Map([["test",key]])}
let row,fail=false,legacy=[]
const db={from(table){
 if(table==="app_wallets")return {select(){return this},eq(){return this},limit(){return {data:legacy}}}
 assert.equal(table,"app_seeds")
 return {select(){return this},eq(){return this},async maybeSingle(){return fail?{error:{}}:{data:row}},
 async insert(data){if(row)return {error:{message:"duplicate"}};row=data;return {}}}
}}
const read=()=>фразаПользователя(db,{id:"qa"},keys)
const [a,b]=await Promise.all([read(),read()])
assert.ok(a===b && a.split(" ").length===24)
const addresses=phrase=>[
 Keypair.fromSeed(ключПути(phrase,ПУТЬ_SOLANA)).publicKey.toBase58(),
 WalletContractV4.create({workchain:0,publicKey:Buffer.from(nacl.sign.keyPair.fromSeed(ключПути(phrase,ПУТЬ_TON)).publicKey)}).address.toString(),
 HDNodeWallet.fromPhrase(phrase,undefined,ПУТЬ_EVM).address
]
assert.deepEqual(addresses(a),addresses(await read()))
assert.equal(new Set(addresses(a)).size,3)
const original=row.seed_enc
fail=true
await assert.rejects(read,/seed_unavailable/)
assert.ok(row.seed_enc===original)
row=null;fail=false;legacy=[{chain:"ton"}]
await assert.rejects(read,/legacy_wallet/)
assert.equal(row,null)
console.log("Shared wallet creation, concurrent access, restore and read failure OK")
