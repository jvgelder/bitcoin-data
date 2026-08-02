// Independent deterministic sender arithmetic and structural block commitments.
// These are public synthetic keys and unsigned transactions, not mined chain data.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
const require = createRequire(new URL('../light-client/package.json', import.meta.url));
const secp = require('tiny-secp256k1');
const { Block, Transaction } = require('bitcoinjs-lib');
const hex = bytes => Buffer.from(bytes).toString('hex');
const scalar = value => Buffer.from(value.toString(16).padStart(64,'0'),'hex');
const ser32 = value => { const b=Buffer.alloc(4); b.writeUInt32BE(value); return b; };
const N=BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');
const tagged=(tag,...parts)=>{const h=createHash('sha256').update(tag).digest();return createHash('sha256').update(Buffer.concat([h,h,...parts])).digest();};
const scan=scalar(7n), spend=scalar(13n), spendPoint=secp.pointFromScalar(spend,true), scanPoint=secp.pointFromScalar(scalar(11n),true);
const shared=secp.pointMultiply(scanPoint,scan,true);
function receive(k,label=null) {
 const t=BigInt('0x'+hex(tagged('BIP0352/SharedSecret',Buffer.from(shared),ser32(k))));
 const l=label===null?0n:BigInt('0x'+hex(tagged('BIP0352/Label',scan,ser32(label))));
 const point=secp.pointAddScalar(spendPoint,scalar((t+l)%N),true);
 return '5120'+hex(point.slice(1));
}
const cbScript='5120'+hex(secp.pointFromScalar(scalar(3n),true).slice(1));
const decoy='5120'+hex(secp.pointFromScalar(scalar(2n),true).slice(1));
// k order intentionally differs from vout order. k=0 is a one-satoshi payment.
const scripts=[receive(2,0),receive(0),decoy,receive(1,3)];
const values=[700n,1n,900n,1200n];
const payment=new Transaction();payment.addInput(new Uint8Array(32).fill(17),0);
scripts.forEach((s,i)=>payment.addOutput(Buffer.from(s,'hex'),values[i]));
function coinbase(seed){const tx=new Transaction();tx.addInput(new Uint8Array(32),0xffffffff,undefined,Uint8Array.from([1,seed]));tx.addOutput(Buffer.from(cbScript,'hex'),5000000000n);return tx;}
const spending=new Transaction();spending.addInput(payment.getHash(),1);spending.addOutput(Uint8Array.from([0x6a]),0n);
function block(txs,previous='00'.repeat(32),nonce=1){const b=new Block();b.prevHash=Buffer.from(previous,'hex').reverse();b.transactions=txs;b.merkleRoot=Block.calculateMerkleRoot(txs);b.timestamp=1700000000;b.bits=0x207fffff;b.nonce=nonce;return b;}
function fp(b,script,width){return BigInt('0x'+hex(tagged('bitcoindata/light-truncated-output-hash/v1',Buffer.from(b.getHash()),Buffer.from(script.slice(4),'hex'))))>>BigInt(256-width);}
const first=block([coinbase(42),payment]);
const width=Math.ceil(Math.log2(8*first.toBuffer().length*2));
let nonce=1;
for(;nonce<=2000000;nonce++){first.nonce=nonce;if(fp(first,decoy,width)===fp(first,receive(3),width))break;}
if(nonce>2000000)throw Error('collision search exhausted');
const second=block([coinbase(43),spending],first.getId(),nonce+1);
const owned=block([coinbase(45),payment]);
let ownedNonce=1;
for(;ownedNonce<=2000000;ownedNonce++){owned.nonce=ownedNonce;if(fp(owned,scripts[1],width)===fp(owned,scripts[3],width))break;}
if(ownedNonce>2000000)throw Error('owned collision search exhausted');
const ownedSpend=block([coinbase(46),spending],owned.getId(),ownedNonce+1);
const same=block([coinbase(44),payment,spending],'00'.repeat(32),2);
function input(b,height,firstTid){return {
 height,first_tid:firstTid,raw_hex:hex(b.toBuffer()),raw_block_bytes:b.toBuffer().length,
 block_hash:b.getId(),previous_block_hash:hex(b.prevHash).match(/../g).reverse().join(''),
 p2tr_output_count:b.transactions.reduce((n,tx)=>n+tx.outs.filter(o=>o.script.length===34&&o.script[0]===0x51&&o.script[1]===0x20).length,0),
 txs:b.transactions.map(tx=>({txid_internal:hex(tx.getHash()),
  inputs:tx.isCoinbase()?[]:tx.ins.map(i=>({txid_internal:hex(i.hash),vout:i.index})),
  outputs:tx.outs.flatMap((o,vout)=>o.script.length===34&&o.script[0]===0x51&&o.script[1]===0x20?[{vout,key:hex(o.script.slice(2))}]:[]),
  tweak:tx.getId()===payment.getId()?hex(scanPoint):null})),
};}
function scenario(name,blocks,base,spentHeight){return {name,blocks,
 reuse_first_seen:[{key:scripts[2].slice(4),height:blocks[0].height-1008}],
 expected_outputs:[
  {tid:base+1,vout:0,k:2,label:0,value_sat:700,spent_height:null},
  {tid:base+2,vout:1,k:0,label:null,value_sat:1,spent_height:spentHeight},
  {tid:base+4,vout:3,k:1,label:3,value_sat:1200,spent_height:null}],
 expected_balance_sat:1900,expected_spent_tid:base+2,
 };}
const document={version:1,note:'Public deterministic test keys; synthetic unsigned blocks with commitment checks, no consensus/tweak-input reconstruction claim.',
 wallet:{private_scan_key:hex(scan),private_spend_key:hex(spend)},scan_point:hex(scanPoint),
 scripts,collision:{labels:2,width,nonce,owned_nonce:ownedNonce,decoy_script:decoy,candidate_script:receive(3),k:3},
 scenarios:[scenario('later-spend',[input(first,1108,500),input(second,1109,505)],500,1109),scenario('same-block',[input(same,2208,700)],700,2208),scenario('owned-collision',[input(owned,3308,900),input(ownedSpend,3309,905)],900,3309)]};
const out=new URL('./fixtures/pruning-safety/inputs.json',import.meta.url);const text=JSON.stringify(document,null,2)+'\n';
if(process.argv.includes('--check')){if(readFileSync(out,'utf8')!==text)throw Error('pruning input fixture differs');}else writeFileSync(out,text);
console.log(`Independent pruning inputs ${process.argv.includes('--check')?'checked':'written'}; actual ${width}-bit collision at nonce ${nonce}`);
