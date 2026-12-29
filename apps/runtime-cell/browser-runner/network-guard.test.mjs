import assert from 'node:assert/strict';import {test} from 'node:test';import {EventEmitter} from 'node:events';
const impl=await import('./network-guard.mjs').catch(()=>({}));
const origin='http://app.localhost:3000';
async function fixture(overrides={},options={}){
 assert.equal(typeof impl.installNetworkGuard,'function','shared guard is not implemented');
 const calls=[],context=new EventEmitter(),page={};let route,ws,denials=0;
 context.routeWebSocket=async(_,fn)=>{ws=fn;calls.push('ws.guard')};context.route=async(_,fn)=>{route=fn;calls.push('http.guard')};
 const guard=await impl.installNetworkGuard(context,{origin,remaining:()=>30_000,onDenied:()=>{denials++},...options});guard.bindPage(page);
 const response={status:()=>200,headers:()=>({}),body:async()=>Buffer.from('ok'),dispose:async()=>calls.push('dispose'),...overrides};
 const handle=async({url=origin+'/',owner=page,post=null,navigation=false,type=navigation?'document':'fetch',parent=null,fetch,method}={})=>{const request={url:()=>url,frame:()=>({page:()=>owner,parentFrame:()=>parent}),postDataBuffer:()=>post,isNavigationRequest:()=>navigation,resourceType:()=>type,...(method?{method:()=>method}:{})};requests.push(request);return route({request:()=>request,abort:async()=>calls.push('abort'),fetch:async opts=>{calls.push(['fetch',opts]);return fetch?fetch(opts):response},fulfill:async()=>calls.push('fulfill'),continue:async opts=>calls.push(['continue',opts])});};
 const requests=[];
 return {guard,calls,handle,ws,context,page,requests,denials:()=>denials};
}
test('allowed HTTP uses one zero-redirect fetch and disposes response',async()=>{
 const f=await fixture();await f.handle();f.guard.check();assert.deepEqual(f.calls,['ws.guard','http.guard',['fetch',{maxRedirects:0,timeout:impl.LATE_UPSTREAM_TIMEOUT_MS}],'fulfill','dispose']);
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
 const f=await fixture();await f.ws(socket(f,'ws://app.localhost:3000/_next/webpack-hmr?id=1'));f.guard.check();
 assert.equal(f.denials(),0);assert.deepEqual(f.calls.filter(c=>Array.isArray(c)),[['ws.connect','ws://app.localhost:3000/_next/webpack-hmr?id=1']]);assert.ok(!f.calls.includes('ws.close'));
});
for(const url of['ws://app.localhost:9999/','ws://other.kody.internal:3000/','wss://app.localhost:3000/','wss://cdn.example.com/socket','ws://user:pw@app.localhost:3000/','not a url'])test(`a WebSocket to ${url} is terminal and never reaches a server`,async()=>{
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
 const f=await fixture();f.ws({url:()=>'ws://app.localhost:9999/',close:()=>f.calls.push('ws.close')});assert.throws(()=>f.guard.check(),/^Error: browser network policy refused$/);assert.equal(f.denials(),1);
 const popup={close:async()=>f.calls.push('popup.close')};f.context.emit('page',popup);await Promise.resolve();assert.ok(f.calls.includes('popup.close'));assert.equal(f.denials(),1);
});

test('finish fences future callbacks and waits for an in-flight refusal before allowing proof',async()=>{
 let rejectBody;const f=await fixture({body:()=>new Promise((_,reject)=>{rejectBody=reject})});
 const pending=f.handle({navigation:true});while(!rejectBody)await Promise.resolve();
 assert.equal(typeof f.guard.finish,'function');const finished=f.guard.finish();rejectBody(new Error('fixture body failure'));
 await assert.rejects(finished,/browser network policy refused/);await pending;
 const before=f.calls.filter(c=>Array.isArray(c)&&c[0]==='fetch').length;await f.handle();assert.equal(f.calls.filter(c=>Array.isArray(c)&&c[0]==='fetch').length,before);
});

test('finish has a bounded deadline for an unresolved route and never allows proof',async()=>{
 let expire,resolveBody,cleared=false;const f=await fixture({body:()=>new Promise(resolve=>{resolveBody=resolve})},{setTimer:fn=>{expire=fn;return 1},clearTimer:()=>{cleared=true}});
 const route=f.handle({navigation:true});while(!resolveBody)await Promise.resolve();const finished=f.guard.finish();expire();await assert.rejects(finished,/browser network policy refused/);assert.equal(cleared,true);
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
 ['http://0.0.0.0:9099/emulator/config','http://app.localhost:9099/emulator/config'],
 ['http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake','http://app.localhost:9099/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=fake'],
 ['http://localhost:5001/proj/us-central1/api','http://app.localhost:5001/proj/us-central1/api'],
 ['http://[::1]:9093/google.firestore.v1.Firestore/Listen/channel','http://app.localhost:9093/google.firestore.v1.Firestore/Listen/channel'],
 ['http://app.localhost:9099/emulator/v1/projects/p/config','http://app.localhost:9099/emulator/v1/projects/p/config'],
 ['http://LOCALHOST/','http://app.localhost/'],
])test(`a request to ${url} is fetched from the app's service at ${new URL(target).host}`,async()=>{
 const f=await fixture();await f.handle({url});f.guard.check();
 assert.equal(f.denials(),0);assert.deepEqual(f.calls.filter(c=>Array.isArray(c)),[['fetch',{...(target===url?{}:{url:target}),maxRedirects:0,timeout:impl.LATE_UPSTREAM_TIMEOUT_MS}]]);assert.ok(f.calls.includes('fulfill'));
});
test('a loopback request from another page, or past the fence, is still terminal',async()=>{
 const f=await fixture();await f.handle({url:'http://127.0.0.1:9099/',owner:{}});assert.throws(()=>f.guard.check());assert.ok(!f.calls.some(c=>Array.isArray(c)&&c[0]==='fetch'));
});
// What could be another service's backend stays terminal: an aborted call to it would make both sides look alike.
for(const url of['http://10.0.0.7/','http://cypress:8080/','http://api.kody.internal/','http://other.kody.internal:3000/','http://svc.local/','https://127.0.0.1:9099/','https://0.0.0.0:9099/','https://app.localhost:3000/','http://user:pw@127.0.0.1:9099/','http://user:pw@app.localhost:3000/','http://foo.localhost:3000/'])test(`a request to ${url} is still terminal`,async()=>{
 const f=await fixture();await f.handle({url});assert.throws(()=>f.guard.check(),/browser network policy refused/);assert.equal(f.denials(),1);assert.ok(!f.calls.some(c=>Array.isArray(c)&&c[0]==='fetch'));
});

// A page under test reaches every service of its own environment as it does on a developer machine: its own machine
// (127.0.0.1) at the port that service publishes, or the compose service's name. The claim's services are a closed map
// the cell sends in the job; a name outside it is a real backend this claim does not have, and stays terminal.
const network={services:{api:'api.svc.kody.internal',web:'web.svc.kody.internal',db_1:'db_1.svc.kody.internal','api.dev':'api.dev.svc.kody.internal'},loopback:{8080:{service:'api',port:3000},9099:{service:'web',port:9099}}};
const fetched=f=>f.calls.filter(c=>Array.isArray(c)&&c[0]==='fetch');
for(const [url,target]of[
 ['http://localhost:8080/v1/users?x=1','http://api.svc.kody.internal:3000/v1/users?x=1'],
 ['http://127.0.0.1:8080/health','http://api.svc.kody.internal:3000/health'],
 ['http://[::1]:9099/emulator/v1','http://web.svc.kody.internal:9099/emulator/v1'],
 ['http://api:8080/v1/users','http://api.svc.kody.internal:8080/v1/users'],
 ['http://API:8080/v1/users','http://api.svc.kody.internal:8080/v1/users'],
 ['http://api/v1','http://api.svc.kody.internal/v1'],
 ['http://db_1:5432/x','http://db_1.svc.kody.internal:5432/x'],
 ['http://api.dev:80/x','http://api.dev.svc.kody.internal/x'],
])test(`with the claim's services, ${url} is fetched from ${target}`,async()=>{
 const f=await fixture({},{network});await f.handle({url});f.guard.check();
 assert.equal(f.denials(),0);assert.deepEqual(fetched(f),[['fetch',{url:target,maxRedirects:0,timeout:impl.LATE_UPSTREAM_TIMEOUT_MS}]]);assert.ok(f.calls.includes('fulfill'));
});
test('a loopback port no service publishes still reaches the target service',async()=>{
 const f=await fixture({},{network});await f.handle({url:'http://localhost:5001/fn'});f.guard.check();
 assert.deepEqual(fetched(f),[['fetch',{url:'http://app.localhost:5001/fn',maxRedirects:0,timeout:impl.LATE_UPSTREAM_TIMEOUT_MS}]]);
});
test('the app\'s own host does not move with the loopback map',async()=>{
 const f=await fixture({},{network});await f.handle({url:'http://app.localhost:8080/x'});f.guard.check();
 assert.deepEqual(fetched(f),[['fetch',{maxRedirects:0,timeout:impl.LATE_UPSTREAM_TIMEOUT_MS}]]);
});
test('a service name is routed, not aborted as a public third party',async()=>{
 const blocked=[];const f=await fixture({},{network,onBlocked:h=>blocked.push(h)});await f.handle({url:'http://api.dev/x'});f.guard.check();
 assert.deepEqual(blocked,[]);assert.equal(fetched(f).length,1);
});
test('a public third party is still aborted without a denial when the claim has services',async()=>{
 const blocked=[];const f=await fixture({},{network,onBlocked:h=>blocked.push(h)});await f.handle({url:'https://www.googletagmanager.com/gtm.js'});f.guard.check();
 assert.equal(f.denials(),0);assert.deepEqual(blocked,['www.googletagmanager.com']);assert.equal(fetched(f).length,0);
});
// Not in the closed map, or not plain http without credentials: terminal, an aborted call to a real backend would make both sides look alike.
for(const url of['http://cypress:8080/','http://ghost/','http://api.svc.kody.internal:3000/','http://web.svc.kody.internal/','https://api:8080/','https://localhost:8080/','http://user:pw@api:8080/','http://user:pw@localhost:8080/','http://apix:8080/','http://10.0.0.7:8080/'])test(`with the claim's services, ${url} is still terminal`,async()=>{
 const f=await fixture({},{network});await f.handle({url});assert.throws(()=>f.guard.check(),/browser network policy refused/);assert.equal(f.denials(),1);assert.equal(fetched(f).length,0);
});
test('a service call from another page, or past the fence, is terminal',async()=>{
 const f=await fixture({},{network});await f.handle({url:'http://api:8080/',owner:{}});assert.throws(()=>f.guard.check());assert.equal(fetched(f).length,0);
 const g=await fixture({},{network});await g.guard.finish();await g.handle({url:'http://api:8080/'});assert.equal(fetched(g).length,0);
});
test('without a network a service name is as foreign as before',async()=>{
 const f=await fixture();await f.handle({url:'http://api:8080/'});assert.throws(()=>f.guard.check());assert.equal(fetched(f).length,0);
});
test('a network the guard is given is checked: a reachable name outside the cell\'s suffix refuses the install',async()=>{
 const context=new EventEmitter();context.routeWebSocket=async()=>{};context.route=async()=>{};
 await assert.rejects(impl.installNetworkGuard(context,{origin,remaining:()=>5000,network:{services:{api:'api.example.com'}}}),/browser network policy refused/);
});

// A denial names its reason as a closed category and never carries the URL, query, header or body of the page.
const categoryOf=guard=>{try{guard.check();}catch(e){return e;}return undefined;};
for(const [name,request,category]of[
 ['a host that is not a claim service',{url:'http://other.kody.internal:3000/x?q=PRIVATE_QUERY'},'foreign_host'],
 ['https to the app\'s own host',{url:'https://app.localhost/'},'service_https'],
 ['https to the page\'s own machine',{url:'https://127.0.0.1:3000/'},'service_https'],
 ['a credentialed URL',{url:'http://user:PRIVATE_PW@app.localhost:3000/'},'credentialed_url'],
 ['a request of a foreign page',{owner:{}},'foreign_page'],
 ['an oversized post',{post:Buffer.alloc(1024*1024+1)},'oversized'],
])test(`a denial for ${name} carries category ${category} and nothing of the request`,async()=>{
 const seen=[],f=await fixture({}, {onDenied:c=>seen.push(c)});await f.handle(request);
 const error=categoryOf(f.guard);assert.ok(error,'no denial');assert.equal(error.category,category);assert.deepEqual(seen,[category]);
 assert.equal(error.message,'browser network policy refused');assert.ok(!JSON.stringify({m:error.message,s:error.stack?.split('\n')[0],c:error.category}).includes('PRIVATE'));
});
for(const [name,response,category]of[['a redirect',{status:()=>302},'redirect'],['large headers',{headers:()=>({'x-large':'x'.repeat(32769)})},'oversized'],['a large body',{body:async()=>Buffer.alloc(8*1024*1024+1)},'oversized']])test(`${name} upstream is category ${category}`,async()=>{
 const f=await fixture(response);await f.handle();assert.equal(categoryOf(f.guard).category,category);
});
test('the page\'s top-level document whose upstream fails or times out is upstream_failed',async()=>{
 const f=await fixture({body:async()=>{throw new Error('PRIVATE_UPSTREAM')}});await f.handle({navigation:true});const error=categoryOf(f.guard);assert.equal(error.category,'upstream_failed');assert.ok(!error.message.includes('PRIVATE'));
});
test('the first denial names the round; later ones never change it',async()=>{
 const seen=[],f=await fixture({},{onDenied:c=>seen.push(c)});await f.handle({url:'http://other.kody.internal:3000/'});await f.handle({owner:{}});
 assert.equal(categoryOf(f.guard).category,'foreign_host');assert.deepEqual(seen,['foreign_host']);
});
test('a WebSocket to another origin is category websocket, a popup foreign_page',async()=>{
 let f=await fixture();await f.ws(socket(f,'wss://cdn.example.com/socket'));assert.equal(categoryOf(f.guard).category,'websocket');
 f=await fixture();f.context.emit('page',{close:async()=>{}});assert.equal(categoryOf(f.guard).category,'foreign_page');
});
test('a request after the fence is late_request',async()=>{
 const f=await fixture();await f.guard.finish();await f.handle();assert.equal(categoryOf(f.guard).category,'late_request');
});
test('the categories are closed and each has one runner exit code, apart from the job refusal (2) and the deadline (3)',()=>{
 assert.ok(impl.NETWORK_DENIAL_CATEGORIES.includes('network_other'));
 const codes=impl.NETWORK_DENIAL_CATEGORIES.map(c=>impl.networkDenialExit(new impl.NetworkPolicyError(c)));
 assert.equal(new Set(codes).size,codes.length);for(const c of codes)assert.ok(c>=20&&c<=39,String(c));
 assert.equal(new impl.NetworkPolicyError('not-a-category').category,'network_other');
 assert.equal(new impl.NetworkPolicyError().category,'network_other');
 assert.equal(impl.networkDenialExit(new Error('x')),undefined);
});

// A page the app redirects to a login route says so (login_redirect), by the path of the Location alone: never the query, the host or the URL.
for(const [name,location,navigation,category]of[
 ['a navigation redirected to /login','/login?next=/orders%3Ftoken%3DPRIVATE_QUERY',true,'login_redirect'],
 ['a navigation redirected to a sign-in path of an identity provider','https://idp.example.invalid/realms/x/protocol/openid-connect/auth?client_id=PRIVATE_QUERY',true,'login_redirect'],
 ['a navigation redirected to /users/sign_in','/users/sign-in',true,'login_redirect'],
 ['a navigation redirected to another page','/orders/42',true,'redirect'],
 ['a navigation redirected with no Location','',true,'redirect'],
 ['a fetch redirected to /login (the page may be signed in; its API refused it)','/login',false,'redirect'],
 ['a navigation to /blog redirected to /catalog (no login word in the path)','/catalog',true,'redirect'],
])test(`${name} is category ${category}`,async()=>{
 const f=await fixture({status:()=>302,headers:()=>location?{location}:{}});
 await f.handle({navigation});const error=categoryOf(f.guard);assert.equal(error.category,category);assert.ok(!JSON.stringify([error.message,error.category,error.stack?.split('\n')[0]]).includes('PRIVATE'));
});
test('the login category is one of the closed list, with an exit code of its own',()=>{
 assert.ok(impl.NETWORK_DENIAL_CATEGORIES.includes('login_redirect'));
});

// A Firebase app (Firestore listeners, auth listeners) holds long-poll requests to its own emulators: they cannot finish
// within the guard's bound by design. A subresource that fails, times out or is still pending at the fence is aborted and
// counted; the round goes on and the probe's own steps decide. Only the page's top-level document ends the round.
const timeoutError=()=>Object.assign(new Error('apiRequestContext.fetch: Timeout 3000ms exceeded PRIVATE_URL'),{name:'TimeoutError'});
for(const [name,type,fetch,outcome]of[
 ['an xhr whose upstream fails','xhr',async()=>{throw new Error('ECONNRESET PRIVATE_URL')},'failed'],
 ['a fetch that times out (a Firestore long-poll)','fetch',async()=>{throw timeoutError()},'timed_out'],
 ['an eventsource that times out','eventsource',async()=>{throw timeoutError()},'timed_out'],
 ['a script whose upstream fails','script',async()=>{throw new Error('x')},'failed'],
 ['a media request whose upstream fails (counted as other)','media',async()=>{throw new Error('x')},'failed'],
])test(`${name} is aborted and counted, never a denial`,async()=>{
 const f=await fixture();await f.handle({url:'http://127.0.0.1:8080/google.firestore.v1.Firestore/Listen/channel?PRIVATE_QUERY',type,fetch});f.guard.check();
 assert.equal(f.denials(),0);assert.ok(f.calls.includes('abort'));assert.ok(!f.calls.includes('fulfill'));
 const bucket=type==='media'?'other':type;assert.deepEqual(f.guard.subresources(),{[outcome]:{[bucket]:1}});
 assert.equal(f.guard.unmeasured(f.requests[0]),true);assert.ok(!JSON.stringify(f.guard.subresources()).includes('PRIVATE'));
 await f.handle();f.guard.check();assert.ok(f.calls.includes('fulfill'));assert.equal(f.guard.unmeasured(f.requests[1]),false);
 await f.guard.finish();f.guard.check();
});
test('a document in a child frame is a subresource: its failure is counted, not a denial',async()=>{
 const f=await fixture();await f.handle({navigation:true,parent:{},fetch:async()=>{throw new Error('x')}});f.guard.check();
 assert.deepEqual(f.guard.subresources(),{failed:{document:1}});
});
test('a subresource still pending at the fence is aborted and counted; finish allows the result and no late fulfill',async()=>{
 let expire,resolveFetch;const f=await fixture({},{setTimer:fn=>{expire=fn;return 1},clearTimer:()=>{}});
 const route=f.handle({type:'xhr',fetch:()=>new Promise(resolve=>{resolveFetch=resolve})});while(!resolveFetch)await Promise.resolve();
 assert.equal(f.guard.unmeasured(f.requests[0]),true,'an in-flight subresource is not measured');
 const finished=f.guard.finish();expire();await finished;f.guard.check();assert.equal(f.denials(),0);assert.ok(f.calls.includes('abort'));
 assert.deepEqual(f.guard.subresources(),{pending_at_fence:{xhr:1}});
 resolveFetch({status:()=>200,headers:()=>({}),body:async()=>Buffer.from('late'),dispose:async()=>{}});await route;assert.ok(!f.calls.includes('fulfill'));
 assert.deepEqual(f.guard.subresources(),{pending_at_fence:{xhr:1}},'counted once');
});
test('the top-level document still pending at the fence ends the round, a pending subresource beside it does not change that',async()=>{
 let expire;const f=await fixture({},{setTimer:fn=>{expire=fn;return 1},clearTimer:()=>{}});
 f.handle({type:'fetch',fetch:()=>new Promise(()=>{})});f.handle({navigation:true,fetch:()=>new Promise(()=>{})});await Promise.resolve();
 const finished=f.guard.finish();expire();await assert.rejects(finished,/browser network policy refused/);assert.equal(categoryOf(f.guard).category,'upstream_failed');
});
test('security categories of a subresource stay terminal: a redirect and an oversized body of an xhr deny the round',async()=>{
 for(const [response,category]of[[{status:()=>302},'redirect'],[{body:async()=>Buffer.alloc(8*1024*1024+1)},'oversized']]){
  const f=await fixture(response);await f.handle({type:'xhr'});assert.equal(categoryOf(f.guard).category,category);assert.deepEqual(f.guard.subresources(),{});
 }
});
test('with no tolerated failure the summary is empty',async()=>{
 const f=await fixture();await f.handle();await f.guard.finish();assert.deepEqual(f.guard.subresources(),{});
});

// A Firestore listener (the Listen channel) holds its GET open until data comes: buffered and cut at 3 s, the page never got
// its data and every round of a Firebase app was inconclusive. A GET of the page's script to the claim's own service streams.
const continued=f=>f.calls.filter(c=>Array.isArray(c)&&c[0]==='continue');
for(const [type,url,target]of[
 ['fetch','http://127.0.0.1:9093/google.firestore.v1.Firestore/Listen/channel?VER=8','http://app.localhost:9093/google.firestore.v1.Firestore/Listen/channel?VER=8'],
 ['xhr','http://localhost:5001/proj/us-central1/api/poll','http://app.localhost:5001/proj/us-central1/api/poll'],
 ['eventsource',origin+'/events',undefined],
])test(`a ${type} GET to the claim's own service streams to it, unmeasured and without a denial`,async()=>{
 const f=await fixture();await f.handle({url,type,method:'GET'});f.guard.check();
 assert.equal(f.denials(),0);assert.deepEqual(continued(f),[['continue',target?{url:target}:{}]]);
 assert.ok(!f.calls.some(c=>Array.isArray(c)&&c[0]==='fetch'));assert.ok(!f.calls.includes('fulfill'));assert.equal(f.guard.unmeasured(f.requests[0]),true);
});
for(const [name,request]of[
 ['the page\'s own navigation',{navigation:true,method:'GET'}],
 ['a frame\'s document',{navigation:true,type:'document',parent:{},method:'GET'}],
 ['a script',{type:'script',method:'GET'}],
 ['a POST',{type:'fetch',method:'POST'}],
 ['a GET with a body',{type:'xhr',method:'GET',post:Buffer.from('x')}],
])test(`${name} to the app is still fetched and checked, never streamed`,async()=>{
 const f=await fixture();await f.handle({url:origin+'/x',...request});f.guard.check();
 assert.deepEqual(continued(f),[]);assert.equal(f.calls.filter(c=>Array.isArray(c)&&c[0]==='fetch').length,1);
});
test('a GET to a host that is not the claim\'s is never streamed: a public one is aborted, any other denied',async()=>{
 const pub=await fixture();await pub.handle({url:'https://www.googletagmanager.com/gtm.js',type:'fetch',method:'GET'});pub.guard.check();
 assert.deepEqual(continued(pub),[]);assert.ok(pub.calls.includes('abort'));
 const other=await fixture();await other.handle({url:'http://other.kody.internal:3000/x',type:'fetch',method:'GET'});
 assert.throws(()=>other.guard.check(),/browser network policy refused/);assert.deepEqual(continued(other),[]);
});
test('a streamed GET from another page, or past the fence, is terminal and never streamed',async()=>{
 const f=await fixture();await f.handle({url:origin+'/events',type:'eventsource',method:'GET',owner:{}});assert.throws(()=>f.guard.check());assert.deepEqual(continued(f),[]);
 const g=await fixture();await g.guard.finish();await g.handle({url:origin+'/events',type:'eventsource',method:'GET'});assert.throws(()=>g.guard.check(),/browser network policy refused/);assert.deepEqual(continued(g),[]);
});
const streamedResponse=(f,status,headers={})=>f.context.emit('response',{request:()=>f.requests.at(-1),status:()=>status,headers:()=>headers});
for(const [name,status,headers,category]of[
 ['a redirect',302,{location:'http://app.localhost:3000/elsewhere'},'redirect'],
 ['a redirect to a login route (not the page\'s own: a plain redirect)',302,{location:'/login'},'redirect'],
 ['oversized headers',200,{'x-large':'x'.repeat(32769)},'oversized'],
])test(`${name} answering a streamed GET still denies the round (${category})`,async()=>{
 let why;const f=await fixture({},{onDenied:c=>{why=c}});await f.handle({url:origin+'/events',type:'eventsource',method:'GET'});
 streamedResponse(f,status,headers);assert.throws(()=>f.guard.check(),/browser network policy refused/);assert.equal(why,category);
});
test('a streamed GET answered 200 is no denial, and a response of a request the guard fetched is not read again',async()=>{
 const f=await fixture();await f.handle({url:origin+'/events',type:'eventsource',method:'GET'});streamedResponse(f,200);f.guard.check();
 await f.handle({url:origin+'/x'});streamedResponse(f,302);f.guard.check();assert.equal(f.denials(),0);
});

// The sign-in context (followRedirects) hands a redirect to the claim's own services to the browser, which asks for it
// through the guard again; a redirect anywhere else is still denied, and a probe's context never follows one.
for(const [name,location,options,denied,nav=true]of[
 ['a sign-in redirect to the app itself','/settings',{followRedirects:true},false],
 ['a sign-in redirect to the app by its absolute URL','http://app.localhost:3000/home',{followRedirects:true},false],
 ['a sign-in redirect to another host','http://evil.example/x',{followRedirects:true},true],
 ['a sign-in redirect to https','https://app.localhost:3000/',{followRedirects:true},true],
 ['a sign-in redirect with no Location','',{followRedirects:true},true],
 ['a sign-in redirect to the page\'s own machine','http://localhost:3000/',{followRedirects:true},true],
 ['a sign-in redirect to a loopback address','http://127.0.0.1:3000/',{followRedirects:true},true],
 ['a sign-in redirect with credentials in the URL','http://u:p@app.localhost:3000/',{followRedirects:true},true],

 ['a probe redirect to the app itself','/settings',{},true],
])test(`${name} is ${denied?'denied':'followed'}`,async()=>{
 const f=await fixture({status:()=>302,headers:()=>location?{location}:{}},options);
 await f.handle({navigation:nav});
 if(denied){assert.throws(()=>f.guard.check());assert.ok(!f.calls.includes('fulfill'));}
 else{f.guard.check();assert.equal(f.denials(),0);assert.ok(f.calls.includes('fulfill'));}
});
test('a sign-in form redirected with 307 or 308 is denied: a page that refreshes cannot send the post again',async()=>{
 for(const [status,method,denied]of[[307,'POST',true],[308,'POST',true],[303,'POST',false],[307,'GET',false]]){
  const f=await fixture({status:()=>status,headers:()=>({location:'/home'})},{followRedirects:true});await f.handle({navigation:true,method});
  if(denied)assert.throws(()=>f.guard.check());else f.guard.check();
 }
});
// A subresource of the sign-in page answered with a redirect (to the app or elsewhere) is aborted and counted, never
// followed and never a denial: the sign-in context records nothing. A probe's context still denies it.
for(const [name,location,type]of[['a fetch redirected to the app','/settings','fetch'],['an image redirected to another host','http://evil.example/a.png','image'],['an xhr redirected to /login','/login','xhr']])test(`in the sign-in context ${name} is aborted, never a denial`,async()=>{
 const f=await fixture({status:()=>302,headers:()=>({location})},{followRedirects:true});
 await f.handle({type});f.guard.check();assert.equal(f.denials(),0);
 assert.ok(f.calls.includes('abort'));assert.ok(!f.calls.includes('fulfill'));assert.deepEqual(f.guard.subresources(),{failed:{[type]:1}});
 const p=await fixture({status:()=>302,headers:()=>({location})});await p.handle({type});assert.throws(()=>p.guard.check());
});
test('a streamed request redirected in the sign-in context is still denied: the browser would follow it unrouted',async()=>{
 const f=await fixture({},{followRedirects:true});
 await f.handle({type:'eventsource',method:'GET'});assert.ok(f.calls.some(c=>Array.isArray(c)&&c[0]==='continue'),'streamed');
 const req=f.requests.at(-1);
 f.context.emit('response',{request:()=>req,status:()=>302,headers:()=>({location:'/settings'})});
 assert.throws(()=>f.guard.check());
});
// A signed-in app keeps calling its API (polling, a listener) after its state was read: with finish() here, the first of those
// calls was a late_request and every sign-in on such an app threw the round away.
test('after retire() a request is aborted without a denial, and nothing goes upstream',async()=>{
 const f=await fixture();f.guard.retire();await f.handle({method:'GET'});await f.handle({url:'http://other.kody.internal:3000/'});await f.handle({owner:{}});
 assert.doesNotThrow(()=>f.guard.check());assert.equal(f.denials(),0);assert.equal(f.calls.filter(c=>c==='abort').length,3);assert.ok(!f.calls.some(c=>Array.isArray(c)&&['fetch','continue'].includes(c[0])));
});
test('a request already upstream when the context retires fails without a denial',async()=>{
 const f=await fixture();await f.handle({navigation:true,fetch:async()=>{f.guard.retire();throw new Error('closed');}});
 assert.doesNotThrow(()=>f.guard.check());assert.equal(f.denials(),0);
});
test('retire() still throws what was refused before it',async()=>{
 const f=await fixture();await f.handle({url:'http://other.kody.internal:3000/'});assert.throws(()=>f.guard.retire(),/browser network policy refused/);
});
test('the app on a port of its own localhost name and a published port on localhost stay two addresses',async()=>{
 const f=await fixture({},{network:{services:{api:'api.svc.kody.internal'},loopback:{3000:{service:'api',port:8000}}}});
 await f.handle({url:origin+'/home'});await f.handle({url:'http://localhost:3000/v1'});
 assert.deepEqual(f.calls.filter(c=>Array.isArray(c)).map(([,o])=>o.url),[undefined,'http://api.svc.kody.internal:8000/v1']);
});

// A page that asks for hundreds of scripts at once has some answered after several seconds in the runner's sandbox: cut, the
// page has no code and its sign-in never ends. The bound stays under the navigation's own, so one hung subresource cannot spend it.
test('a slow script gets more than a few seconds, and less than the navigation has',async()=>{
 const {GOTO_TIMEOUT_MS}=await import('./steps.mjs');
 const f=await fixture();await f.handle({url:origin+'/_next/static/chunks/main.js',type:'script',method:'GET'});
 const [,{timeout}]=f.calls.find(c=>Array.isArray(c)&&c[0]==='fetch');
 assert.ok(timeout>=8000,`a script is cut after ${timeout} ms`);assert.ok(timeout<GOTO_TIMEOUT_MS);
 const late=await fixture({},{remaining:()=>1200});await late.handle({url:origin+'/a.js',type:'script',method:'GET'});
 assert.equal(late.calls.find(c=>Array.isArray(c)&&c[0]==='fetch')[1].timeout,1200);
});
// A dashboard just signed in had 33 chunks and 6 feature flags cut at 10 s by an app just reset: the page never showed.
test('what the load event waits for keeps the short bound; a script call, and anything after the load, gets the long one',async()=>{
 const page=new EventEmitter(),context=new EventEmitter();let route;context.routeWebSocket=async()=>{};context.route=async(_,fn)=>{route=fn;};
 const guard=await impl.installNetworkGuard(context,{origin,remaining:()=>60_000});guard.bindPage(page);
 const boundOf=async(type,navigation=false)=>{let timeout;await route({request:()=>({url:()=>origin+'/x',frame:()=>({page:()=>page,parentFrame:()=>null}),postDataBuffer:()=>null,isNavigationRequest:()=>navigation,resourceType:()=>type,method:()=>'POST'}),fetch:async o=>{timeout=o.timeout;return {status:()=>200,headers:()=>({}),body:async()=>Buffer.from('ok'),dispose:async()=>{}};},abort:async()=>{},fulfill:async()=>{}});return timeout;};
 assert.equal(await boundOf('document',true),impl.UPSTREAM_TIMEOUT_MS);
 assert.equal(await boundOf('script'),impl.UPSTREAM_TIMEOUT_MS);assert.equal(await boundOf('xhr'),impl.LATE_UPSTREAM_TIMEOUT_MS);
 page.emit('load');assert.equal(await boundOf('script'),impl.LATE_UPSTREAM_TIMEOUT_MS);
 // The next navigation starts over.
 await boundOf('document',true);assert.equal(await boundOf('script'),impl.UPSTREAM_TIMEOUT_MS);guard.check();
});
