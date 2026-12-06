import assert from 'node:assert/strict';import {test} from 'node:test';import {EventEmitter} from 'node:events';
const impl=await import('./network-guard.mjs').catch(()=>({}));
const origin='http://app.kody.internal:3000';
async function fixture(overrides={},options={}){
 assert.equal(typeof impl.installNetworkGuard,'function','shared guard is not implemented');
 const calls=[],context=new EventEmitter(),page={};let route,ws,denials=0;
 context.routeWebSocket=async(_,fn)=>{ws=fn;calls.push('ws.guard')};context.route=async(_,fn)=>{route=fn;calls.push('http.guard')};
 const guard=await impl.installNetworkGuard(context,{origin,remaining:()=>5000,onDenied:()=>{denials++},...options});guard.bindPage(page);
 const response={status:()=>200,headers:()=>({}),body:async()=>Buffer.from('ok'),dispose:async()=>calls.push('dispose'),...overrides};
 const handle=async({url=origin+'/',owner=page,post=null}={})=>route({request:()=>({url:()=>url,frame:()=>({page:()=>owner}),postDataBuffer:()=>post}),abort:async()=>calls.push('abort'),fetch:async opts=>{calls.push(['fetch',opts]);return response},fulfill:async()=>calls.push('fulfill')});
 return {guard,calls,handle,ws,context,page,denials:()=>denials};
}
test('allowed HTTP uses one zero-redirect fetch and disposes response',async()=>{
 const f=await fixture();await f.handle();f.guard.check();assert.deepEqual(f.calls,['ws.guard','http.guard',['fetch',{maxRedirects:0,timeout:3000}],'fulfill','dispose']);
});
for(const [name,response]of[['redirect',{status:()=>302}],['large headers',{headers:()=>({'x-large':'x'.repeat(32769)})}],['large body',{body:async()=>Buffer.alloc(8*1024*1024+1)}]])test(`refuses ${name}, disposes response and retains a terminal denial`,async()=>{
 const f=await fixture(response);await f.handle();assert.throws(()=>f.guard.check(),/browser network policy refused/);assert.equal(f.denials(),1);assert.ok(f.calls.includes('abort'));assert.ok(f.calls.includes('dispose'));assert.ok(!f.calls.includes('fulfill'));await f.handle();assert.equal(f.denials(),1);assert.equal(f.calls.filter(c=>Array.isArray(c)&&c[0]==='fetch').length,1);
});
test('foreign host/page and oversized post are denied before any upstream',async()=>{
 for(const request of[{url:'http://other.kody.internal:3000/'},{owner:{}},{post:Buffer.alloc(1024*1024+1)}]){const f=await fixture();await f.handle(request);assert.throws(()=>f.guard.check());assert.ok(!f.calls.some(c=>Array.isArray(c)&&c[0]==='fetch'));}
});
const socket=(f,url)=>({url:()=>url,connectToServer:()=>{f.calls.push(['ws.connect',url]);return {}},close:async()=>f.calls.push('ws.close')});
// demo-nextjs#2: the dev server's reload channel is a WebSocket to the app itself; refusing it lost every round.
test('a WebSocket to the app\'s own origin reaches the app and is not a denial',async()=>{
 const f=await fixture();await f.ws(socket(f,'ws://app.kody.internal:3000/_next/webpack-hmr?id=1'));f.guard.check();
 assert.equal(f.denials(),0);assert.deepEqual(f.calls.filter(c=>Array.isArray(c)),[['ws.connect','ws://app.kody.internal:3000/_next/webpack-hmr?id=1']]);assert.ok(!f.calls.includes('ws.close'));
});
for(const url of['ws://app.kody.internal:9999/','ws://other.kody.internal:3000/','wss://app.kody.internal:3000/','wss://cdn.example.com/socket','ws://user:pw@app.kody.internal:3000/','not a url'])test(`a WebSocket to ${url} is terminal and never reaches a server`,async()=>{
 const f=await fixture();await f.ws(socket(f,url));assert.throws(()=>f.guard.check(),/^Error: browser network policy refused$/);
 assert.equal(f.denials(),1);assert.ok(f.calls.includes('ws.close'));assert.ok(!f.calls.some(c=>Array.isArray(c)&&c[0]==='ws.connect'));
});
test('a same-origin WebSocket before the page is bound, or after a denial, is refused',async()=>{
 assert.equal(typeof impl.installNetworkGuard,'function');
 const context=new EventEmitter();let ws;context.routeWebSocket=async(_,fn)=>{ws=fn};context.route=async()=>{};
 const calls=[];const guard=await impl.installNetworkGuard(context,{origin,remaining:()=>5000});
 await ws({url:()=>origin.replace('http','ws')+'/',connectToServer:()=>calls.push('connect'),close:async()=>calls.push('close')});
 assert.throws(()=>guard.check());assert.deepEqual(calls,['close']);
});
test('WebSocket and popup are terminal and cannot disclose URL in an error',async()=>{
 const f=await fixture();f.ws({url:()=>'ws://app.kody.internal:9999/',close:()=>f.calls.push('ws.close')});assert.throws(()=>f.guard.check(),/^Error: browser network policy refused$/);assert.equal(f.denials(),1);
 const popup={close:async()=>f.calls.push('popup.close')};f.context.emit('page',popup);await Promise.resolve();assert.ok(f.calls.includes('popup.close'));assert.equal(f.denials(),1);
});

test('finish fences future callbacks and waits for an in-flight refusal before allowing proof',async()=>{
 let rejectBody;const f=await fixture({body:()=>new Promise((_,reject)=>{rejectBody=reject})});
 const pending=f.handle();while(!rejectBody)await Promise.resolve();
 assert.equal(typeof f.guard.finish,'function');const finished=f.guard.finish();rejectBody(new Error('fixture body failure'));
 await assert.rejects(finished,/browser network policy refused/);await pending;
 const before=f.calls.filter(c=>Array.isArray(c)&&c[0]==='fetch').length;await f.handle();assert.equal(f.calls.filter(c=>Array.isArray(c)&&c[0]==='fetch').length,before);
});

test('finish has a bounded deadline for an unresolved route and never allows proof',async()=>{
 let expire,resolveBody,cleared=false;const f=await fixture({body:()=>new Promise(resolve=>{resolveBody=resolve})},{setTimer:fn=>{expire=fn;return 1},clearTimer:()=>{cleared=true}});
 const route=f.handle();while(!resolveBody)await Promise.resolve();const finished=f.guard.finish();expire();await assert.rejects(finished,/browser network policy refused/);assert.equal(cleared,true);
 resolveBody(Buffer.from('late'));await route;assert.ok(!f.calls.includes('fulfill'));
});

// A page that loads a CDN script, a tag manager or a pixel (a public host, never the app's): the request is aborted, so
// nothing leaves the claim, but the round goes on. Ending it lost every round of such an app before its first step.
for(const url of['https://unpkg.com/leaflet@1.9.4/dist/leaflet.js','https://www.googletagmanager.com/gtm.js?id=x','http://connect.facebook.net/en_US/sdk.js'])test(`a public third-party request (${new URL(url).host}) is aborted without a denial`,async()=>{
 const blocked=[];const f=await fixture({},{onBlocked:host=>blocked.push(host)});await f.handle({url});f.guard.check();
 assert.equal(f.denials(),0);assert.ok(f.calls.includes('abort'));assert.ok(!f.calls.some(c=>Array.isArray(c)&&c[0]==='fetch'));assert.deepEqual(blocked,[new URL(url).host]);
 await f.handle();f.guard.check();assert.ok(f.calls.includes('fulfill'));
});
// The Firebase emulators, a dev API on another port: the page calls its own machine by loopback, or the app's host on
// another port. Each is the app's own service at that port, so it is fetched there and answered inside the claim.
for(const [url,target]of[
 ['http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake','http://app.kody.internal:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake'],
 ['http://localhost:5001/proj/us-central1/api','http://app.kody.internal:5001/proj/us-central1/api'],
 ['http://[::1]:9093/google.firestore.v1.Firestore/Listen/channel','http://app.kody.internal:9093/google.firestore.v1.Firestore/Listen/channel'],
 ['http://app.kody.internal:9099/emulator/v1/projects/p/config','http://app.kody.internal:9099/emulator/v1/projects/p/config'],
 ['http://LOCALHOST/','http://app.kody.internal/'],
])test(`a request to ${url} is fetched from the app's service at ${new URL(target).host}`,async()=>{
 const f=await fixture();await f.handle({url});f.guard.check();
 assert.equal(f.denials(),0);assert.deepEqual(f.calls.filter(c=>Array.isArray(c)),[['fetch',{...(target===url?{}:{url:target}),maxRedirects:0,timeout:3000}]]);assert.ok(f.calls.includes('fulfill'));
});
test('a loopback request from another page, or past the fence, is still terminal',async()=>{
 const f=await fixture();await f.handle({url:'http://127.0.0.1:9099/',owner:{}});assert.throws(()=>f.guard.check());assert.ok(!f.calls.some(c=>Array.isArray(c)&&c[0]==='fetch'));
});
// What could be another service's backend stays terminal: an aborted call to it would make both sides look alike.
for(const url of['http://10.0.0.7/','http://cypress:8080/','http://api.kody.internal/','http://other.kody.internal:3000/','http://svc.local/','https://127.0.0.1:9099/','https://app.kody.internal:3000/','http://user:pw@127.0.0.1:9099/','http://user:pw@app.kody.internal:3000/','http://foo.localhost:3000/'])test(`a request to ${url} is still terminal`,async()=>{
 const f=await fixture();await f.handle({url});assert.throws(()=>f.guard.check(),/browser network policy refused/);assert.equal(f.denials(),1);assert.ok(!f.calls.some(c=>Array.isArray(c)&&c[0]==='fetch'));
});
