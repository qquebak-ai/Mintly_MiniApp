import {Keypair,Transaction} from '@solana/web3.js'
import assert from 'node:assert/strict'
import handler,{buildDevMint} from './api/solana-launch.js'
const owner=Keypair.generate()
const body={wallet:owner.publicKey.toBase58(),name:'Studio',symbol:'STUDIO'}
let status
const res={status(n){status=n;return this},setHeader(){},json(x){return x}}
const run=body=>handler({method:'POST',headers:{},query:{action:'devnet-mint'},body},res)
if(!process.env.SOLANA_RPC){await run(body);assert.equal(status,403)}
else{await run({...body,symbol:'Bad!'});assert.equal(status,400)}
const result=process.env.SOLANA_RPC?await run(body):await buildDevMint({...body,rent:1461600,block:{blockhash:Keypair.generate().publicKey.toBase58(),lastValidBlockHeight:500}})
if(!result.transaction)throw Error(JSON.stringify(result))
const tx=Transaction.from(Buffer.from(result.transaction,'base64'))
assert.equal(tx.instructions.length,6)
assert.equal(tx.feePayer.toBase58(),body.wallet)
assert.equal(tx.signatures[0].signature,null)
assert.equal(tx.signatures[1].publicKey.toBase58(),result.mint)
assert(tx.verifySignatures(false))
assert.equal(tx.instructions[4].data.readBigUInt64LE(1),1000000000000n)
assert.equal(tx.instructions[5].data[2],0)
console.log('OK: 6 instructions, owner signature absent, mint signature valid, fixed supply. No transaction sent.')
