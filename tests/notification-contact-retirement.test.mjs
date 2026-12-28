import { createHash } from 'node:crypto';
import { aid } from './fixtures/agents.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MessengerNotificationProducer } from '../src/notification-producer.ts';
import { serveApi } from '../src/api.ts';
mkdirSync('.test-artifacts', { recursive: true });
const dir=mkdtempSync(join('.test-artifacts','contact-retirement-'));
// Contacts are addresses <agentId>@<principalCid>. Alice and Bob share one peer principal: removing Alice
// retires only Alice's conversation.
const P='C'.repeat(64), REMOVED=`${aid('alice')}@${P}`, KEPT=`${aid('bob')}@${P}`, row=(name,cid=P)=>({name,introducedAs:name,agentId:aid(name),principalCid:cid,address:`${aid(name)}@${cid}`});
let contacts=[row('alice'),row('bob')], unavailable=false, malformed=false, failDelete=true, failRemove=false;
const deliveries=[]; let holdSend, sent, releaseSend;
const service=createServer(async(req,res)=>{
 let body=''; for await(const chunk of req)body+=chunk;
 assert.equal(req.headers.authorization,'Bearer '+'p'.repeat(40));
 deliveries.push({path:req.url,value:JSON.parse(body)});
 if(holdSend && req.url==='/api/v1/send'){sent();await new Promise(r=>releaseSend=r);}
 if(req.url==='/api/v1/delete-target' && failDelete){res.writeHead(503);res.end();return;}
 res.end('{}');
});await new Promise(r=>service.listen(0,'127.0.0.1',r));
const config={origin:`http://127.0.0.1:${service.address().port}`,token:'p'.repeat(40)};
const client={listContacts:async()=>{if(unavailable)throw Error('temporarily unavailable');return malformed?{contacts:[{name:'bob'}]}:{contacts,origins:{}};},
 getHistoryItem:async({wire_id})=>({wire_id,direction:'in',text:'Message',peer:{id:P,name:'Alice'},peer_agent_id:wire_id==='kept'||wire_id==='retryable'?aid('bob'):aid('alice')}),
 removeContact:async({address})=>{if(failRemove)throw Error('removal failed');contacts=contacts.filter(c=>c.address!==address);return {removed:true};}};
let producer=new MessengerNotificationProducer(dir,config,'USER',client,()=>{});
const deps={runtime:{client},push:{},config:{identity:'Me',publicOrigin:'http://messenger.test'},buildInfo:{name:'test',version:'0',sha:'test',dirty:false},watcherStats:()=>({}),events:{subscribe:()=>({next:async()=>null,close(){}})},identityCid:'USER',identityKey:'Me@USER',retireContactNotifications:cid=>producer.retireContact(cid)};
const api=createServer((req,res)=>{void serveApi(req,res,deps);});await new Promise(r=>api.listen(0,'127.0.0.1',r));
const remove=async contact=>{const res=await fetch(`http://127.0.0.1:${api.address().port}/api/contacts/remove`,{method:'POST',headers:{'content-type':'application/json',origin:'http://messenger.test','x-ours-messenger-csrf':'1'},body:JSON.stringify({contact})});await res.text();return res.status;};
const entries=()=>JSON.parse(readFileSync(join(dir,`notification-outbox-${createHash('sha256').update('USER').digest('hex')}.json`),'utf8')).entries;
const admit=(id)=>producer.admit({event:'message_received',sender_id:P,sender_agent_id:id==='kept'||id==='retryable'?aid('bob'):aid('alice'),wire_id:id});
try{
 failRemove=true;assert.equal(await remove('alice'),500);assert.deepEqual(deliveries,[]);assert.equal(contacts.length,2);
 failRemove=false;holdSend=true;const started=new Promise(r=>sent=r);admit('inflight');const running=producer.outbox.drain();await started;
 admit('queued');admit('kept');assert.equal(await remove('alice'),200);
 assert.ok(entries().some(row=>row.operation==='delete-target'));
 // Work queued for another identity of the same principal remains.
 releaseSend();await running;holdSend=false;await producer.outbox.drain();
 const cleanup=deliveries.findIndex(row=>row.path==='/api/v1/delete-target');
 assert.ok(cleanup>deliveries.findIndex(row=>row.value.eventId?.includes('inflight')));
 assert.deepEqual(deliveries[cleanup].value.target,{kind:'contact',contactId:REMOVED});
 assert.ok(entries().some(row=>row.operation==='delete-target')); // outage persists through restart
 await producer.close();producer=new MessengerNotificationProducer(dir,config,'USER',client,()=>{});
 failDelete=false;await producer.outbox.drain();assert.equal(entries().length,0);
 assert.ok(deliveries.some(row=>row.value.eventId?.includes('kept')));assert.ok(!deliveries.some(row=>row.value.eventId?.includes('queued')));
 const before=deliveries.length;admit('late-watch-replay');await producer.outbox.drain();assert.equal(deliveries.length,before);assert.equal(entries().length,0);
 unavailable=true;admit('retryable');await producer.outbox.drain();assert.equal(entries().length,1);
 unavailable=false;malformed=true;await producer.outbox.drain();assert.equal(entries().length,1);
 malformed=false;await producer.outbox.drain();assert.equal(entries().length,0);
 // A delayed cleanup must preserve a contact re-added before service recovery.
 const RECREATED=`${aid('carol')}@${'D'.repeat(64)}`;failDelete=true;contacts=[];producer.retireContact(RECREATED);await producer.outbox.drain();
 assert.ok(entries().some(row=>row.operation==='delete-target'));
 contacts=[row('carol','D'.repeat(64))];failDelete=false;const deletesBefore=deliveries.filter(row=>row.path==='/api/v1/delete-target').length;
 await producer.outbox.drain();assert.equal(entries().length,0);assert.equal(deliveries.filter(row=>row.path==='/api/v1/delete-target').length,deletesBefore);
 // Unsupported persisted cleanup URLs are unknown and remain queued without contact lookups or deletes.
 await producer.close();
 const file=join(dir,`notification-outbox-${createHash('sha256').update('USER').digest('hex')}.json`),saved=JSON.parse(readFileSync(file,'utf8'));
 const oldURL='/fleet/chats?source=messenger&chat=REMOVED';
 const unsupported=[...Array.from({length:33},(_,i)=>oldURL+'&old='+i),oldURL,'/fleet/chats/contacts/%','/fleet/chats/agents/REMOVED','/fleet/chats/contacts/REMOVED?chat='];
 const unknownEntries=unsupported.map((url,i)=>({id:'unsupported-'+i,operation:'delete-target',value:{url}}));
 saved.entries=[...unknownEntries,{id:'known-cleanup',operation:'delete-target',value:{target:{kind:'contact',contactId:REMOVED}}}];
 writeFileSync(file,JSON.stringify(saved));producer=new MessengerNotificationProducer(dir,config,'USER',client,()=>{});
 const deliveredBefore=deliveries.length;await producer.outbox.drain();
 assert.equal(deliveries.length,deliveredBefore+1);assert.deepEqual(deliveries.at(-1).value.target,{kind:'contact',contactId:REMOVED});assert.deepEqual(entries(),unknownEntries);
 saved.entries=unknownEntries;
 // Retiring a canonical payload also matches when old queue records have no sender field.
 const canonical={eventId:'canonical',title:'Update',body:'View',target:{kind:'contact',contactId:REMOVED},anchor:{kind:'messenger-message',wireId:'raw/#message'}};
 saved.entries.push({id:'canonical',value:{},payload:canonical});
 const legacy={eventId:'legacy',title:'Legacy',body:'Retain',url:oldURL};saved.entries.push({id:'legacy',value:{},payload:legacy});
 await producer.close();writeFileSync(file,JSON.stringify(saved));
 producer=new MessengerNotificationProducer(dir,config,'USER',client,()=>{});unavailable=true;
 producer.retireContact(REMOVED);
 assert.ok(!entries().some(row=>row.id==='canonical'));
 assert.ok(entries().some(row=>row.id==='legacy' && row.payload.url===oldURL));
 await producer.outbox.drain();
 assert.ok(!deliveries.some(row=>row.value.eventId==='legacy'));assert.ok(entries().some(row=>row.id==='legacy'&&row.payload.url===oldURL));
 assert.ok(entries().some(row=>row.value.url===oldURL && row.operation==='delete-target'));
 unavailable=false;
 const E='E'.repeat(64),caseBefore=deliveries.length;producer.retireContact(`${aid('Opaque')}@${E}`);producer.retireContact(`${aid('opaque')}@${E}`);await producer.outbox.drain();await producer.outbox.drain();
 const caseTargets=deliveries.slice(caseBefore).filter(row=>row.path==='/api/v1/delete-target'&&[`${aid('Opaque')}@${E}`,`${aid('opaque')}@${E}`].includes(row.value.target?.contactId)).map(row=>row.value.target.contactId).sort();
 assert.deepEqual(caseTargets,[`${aid('Opaque')}@${E}`,`${aid('opaque')}@${E}`],'distinct agents must not share a cleanup operation');
 assert.throws(()=>producer.retireContact(P),/Invalid notification contact/,'a bare principal CID names no single contact');
 contacts=[row('dave','A'.repeat(64))];const hexBefore=deliveries.length;producer.retireContact(`${aid('dave')}@${'a'.repeat(64)}`);await producer.outbox.drain();assert.equal(deliveries.length,hexBefore,'principal CID case variants identify the recreated contact and cancel cleanup');
 console.log('Contact removal canonical address, failed removal preservation, inflight send cleanup order, durable outage/restart, unrelated contact and pending/contact-inventory failure preservation PASS');
}finally{await producer.close();for(const server of [api,service]){server.closeAllConnections();await new Promise(r=>server.close(r));}}
