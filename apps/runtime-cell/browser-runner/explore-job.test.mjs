import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
const impl = await import('./explore-job.mjs').catch(()=>({}));
const req = () => ({steps:[{goto:'/'},{fill:['#name','--config evil']}],viewport:{width:640,height:480},timeoutMs:3000});
const origin='http://app.localhost:3000';
function fake({failure,deny,via,redirect=false,frames=1,targets=1,huge=false,content='- main\n  - status\n    - StaticText "Order for widget placed"',contentError}={}){
 const calls=[];const page={frames:()=>Array.from({length:frames},()=>({})),locator:selector=>({count:async()=>1,first:()=>({fill:async value=>calls.push(['page.fill',selector,value]),click:async()=>{}})}),close:async()=>calls.push(['page.close'])};
 const context=new EventEmitter();let route;
 context.route=async(_pattern,handler)=>{route=handler;calls.push(['route'])};context.routeWebSocket=async()=>calls.push(['websocket.guard']);
 context.newCDPSession=async()=>({send:async(method,params)=>{calls.push(['css',method,params]);if(method==='DOM.getDocument')return {root:{nodeId:1}};if(params.selector==='['||params.selector.includes(':text('))throw new Error('invalid standard CSS');return {nodeId:0};},detach:async()=>calls.push(['css.detach'])});
 context.addInitScript=async(fn,arg)=>calls.push(['init',typeof fn,arg]);context.newPage=async()=>{calls.push(['page']);return page};context.close=async()=>calls.push(['context.close']);
 const browser={newContext:async options=>{calls.push(['context',options]);return context},close:async()=>calls.push(['browser.close']),newBrowserCDPSession:async()=>({send:async method=>method==='Target.getBrowserContexts'?{browserContextIds:['ctx']}:{targetInfos:Array.from({length:targets},(_,n)=>({type:'page',targetId:'page'+n,browserContextId:'ctx'}))},detach:async()=>{}})};
 let requestCount=0;
 const client={command:async tokens=>{
  calls.push(['cli',tokens]);requestCount++;
  if(tokens[0]==='close')return {};
  if(failure&&requestCount===failure){const e=new Error('PRIVATE stderr');e.status='timeout';throw e}
  if(tokens[0]==='open'&&(deny||redirect||via)){
   const response={status:()=>redirect?302:200,headers:()=>({}),dispose:async()=>calls.push(['response.dispose'])};
   await route({request:()=>({url:()=>via??(deny?'http://other.kody.internal:3000/leak':origin+'/'),frame:()=>({page:()=>page})}),abort:async()=>calls.push(['abort']),fetch:async options=>{calls.push(['fetch']);calls.push(['fetch.url',options?.url]);return response},fulfill:async()=>calls.push(['fulfill'])});
  }
  if(tokens[0]==='snapshot'&&tokens.includes('-i'))return {snapshot:huge?'x'.repeat(9000):'- textbox Name [ref=e1]',refs:{e1:{role:'textbox',name:'Name'}}};
  if(tokens[0]==='snapshot'){if(contentError)throw contentError;return {snapshot:content,refs:{e1:{role:'textbox',name:'Name'}}};}
  if(tokens[0]==='get'&&tokens[1]==='attr')return {value:tokens[3]==='data-testid'?'name-field':null};
  return {};
 }};
 return {calls,page,context,browser,client,chromium:{launch:async options=>{calls.push(['launch',options]);return browser}},getEndpoint:async()=> 'ws://127.0.0.1:9222/devtools/browser/owned'};
}
async function run(f, request=req(), more={}){assert.equal(typeof impl.runExplore,'function','typed explorer is not implemented');return impl.runExplore(request,{origin,chromium:f.chromium,clientFactory:()=>f.client,getEndpoint:f.getEndpoint,...more})}

test('request remains the closed prefix, first goto, bounded and CSS only',()=>{
 assert.equal(typeof impl.checkExploreRequest,'function','request validator is not implemented');
 assert.deepEqual(impl.checkExploreRequest(req()),req());
 for(const changed of [{...req(),extra:true},{...req(),steps:[{click:'#x'}]},{...req(),steps:[{goto:'/'},{screenshot:'x'}]},{...req(),steps:[{goto:'/'},{click:'@e1'}]},{...req(),steps:[{goto:'/'},{click:'internal:role=button'}]},{...req(),steps:[{goto:'/'},{click:'xpath=//x'}]},{...req(),steps:Array.from({length:11},()=>({goto:'/'}))},{...req(),timeoutMs:30001}]) assert.throws(()=>impl.checkExploreRequest(changed));
});
test('prefix then snapshot/ref attrs becomes a bounded unique main-frame CSS candidate',async()=>{
 const f=fake();const result=await run(f);
 assert.equal(result.status,'observed');assert.equal(result.actionsCompleted,2);assert.equal(result.candidates.length,1);assert.equal(result.candidates[0].selector,'[data-testid="name-field"]');
 assert.ok(f.calls.findIndex(x=>x[0]==='route')<f.calls.findIndex(x=>x[0]==='page'));
 assert.equal(f.calls.find(x=>x[0]==='context')[1].serviceWorkers,'block');
 assert.deepEqual(f.calls.filter(x=>x[0]==='cli').slice(0,2).map(x=>x[1]),[['open',origin+'/'],['snapshot','-i']]);
 assert.ok(f.calls.some(x=>x[0]==='page.fill'&&x[1]==='#name'&&x[2]==='--config evil'));
 assert.ok(f.calls.some(x=>x[0]==='browser.close'));assert.ok(f.calls.some(x=>x[0]==='context.close'));
});
test('first denial ends the job without navigation recovery, remaining actions or snapshots',async()=>{
 const f=fake({deny:true});const result=await run(f);
 assert.equal(result.status,'blocked');assert.equal(result.actionsCompleted,0);assert.deepEqual(result.candidates,[]);
 assert.equal(f.calls.filter(x=>x[0]==='cli'&&x[1][0]!=='close').length,1);assert.ok(!f.calls.some(x=>x[0]==='fetch'));
});
// Exploration reaches the claim's services the way a replay does: the page's API by loopback port or by service name.
const services={api:'api.svc.kody.internal'},network={services,loopback:{8080:{service:'api',port:3000}}};
for(const [via,target]of[['http://localhost:8080/v1/me','http://api.svc.kody.internal:3000/v1/me'],['http://api:8080/v1/me','http://api.svc.kody.internal:8080/v1/me']])test(`exploration fetches ${via} from the claim's service`,async()=>{
 const f=fake({via});const result=await run(f,req(),{network});
 assert.equal(result.status,'observed');assert.deepEqual(f.calls.find(x=>x[0]==='fetch.url'),['fetch.url',target]);assert.ok(f.calls.some(x=>x[0]==='fulfill'));
});
for(const via of['http://ghost:8080/v1/me','http://other.kody.internal:8080/v1/me','https://api:8080/v1/me'])test(`exploration still ends on ${via}, a host the claim has no service for`,async()=>{
 const f=fake({via});const result=await run(f,req(),{network});
 assert.equal(result.status,'blocked');assert.ok(!f.calls.some(x=>x[0]==='fetch'));
});
test('exploration refuses a network that is not the closed map before any browser starts',async()=>{
 const f=fake();await assert.rejects(run(f,req(),{network:{services:{api:'api.example.com'}}}),/invalid service network/);
 assert.ok(!f.calls.some(x=>x[0]==='launch'));
});
test('exploration passes the claim\'s services to Chromium\'s resolver untouched: only the app host is excluded',async()=>{
 const f=fake();await run(f,req(),{network});
 assert.ok(f.calls.find(x=>x[0]==='launch')[1].args.includes('--host-resolver-rules=MAP app.localhost app.kody.internal, MAP * ~NOTFOUND, EXCLUDE app.kody.internal'));
});
test('redirect is unsupported, aborts the job and disposes the fetched response',async()=>{
 const f=fake({redirect:true});const result=await run(f);
 assert.equal(result.status,'blocked');assert.ok(f.calls.some(x=>x[0]==='abort'));assert.ok(f.calls.some(x=>x[0]==='response.dispose'));assert.ok(!f.calls.some(x=>x[0]==='fulfill'));
});
test('CLI timeout is typed and terminal; raw errors never become an observation',async()=>{
 const f=fake({failure:2});const result=await run(f);
 assert.equal(result.status,'timeout');assert.equal(result.actionsCompleted,2);assert.equal(result.snapshot,'');assert.ok(!JSON.stringify(result).includes('PRIVATE'));
 assert.equal(f.calls.filter(x=>x[0]==='cli'&&x[1][0]!=='close').length,2);
});
test('a foreign context/page is refused before any CLI attach/action',async()=>{
 const f=fake({targets:2});const result=await run(f);
 assert.equal(result.status,'blocked');assert.equal(f.calls.filter(x=>x[0]==='cli').length,0);
});
test('iframe content never promotes a main-document CSS candidate',async()=>{
 const f=fake({frames:2});const result=await run(f);
 assert.equal(result.status,'observed');assert.deepEqual(result.candidates,[]);assert.ok(!f.calls.some(x=>x[0]==='cli'&&x[1][0]==='get'));
});
test('snapshot output is bounded and reports truncation',async()=>{
 const result=await run(fake({huge:true}));assert.equal(result.status,'observed');assert.equal(result.snapshot.length,8000);assert.equal(result.truncated,true);
});
test('a Chromium launch resolving after deadline is closed without creating a context',async()=>{
 const f=fake();let launch,expire,started;const ready=new Promise(resolve=>started=resolve);f.chromium.launch=()=>new Promise(resolve=>{launch=resolve;started();});
 const pending=run(f,req(),{setTimer:fn=>{expire=fn;return 1},clearTimer:()=>{}});
 await ready;expire();const result=await pending;
 assert.equal(result.status,'timeout');launch(f.browser);await new Promise(resolve=>setImmediate(resolve));
 assert.ok(f.calls.some(x=>x[0]==='browser.close'));assert.ok(!f.calls.some(x=>x[0]==='context'));
});
test('the browser CSS parser rejects malformed selectors before CLI actions',async()=>{
 const f=fake();
 const request=req();request.steps.push({click:'['});const result=await run(f,request);
 assert.equal(result.status,'blocked');assert.equal(f.calls.filter(x=>x[0]==='cli').length,0);
});
test('unknown viewport controls are refused rather than passed to Chromium',()=>{
 assert.throws(()=>impl.checkExploreRequest({...req(),viewport:{...req().viewport,permissions:['clipboard-read']}}));
});
test('optional candidates stop before deadline without discarding a useful snapshot',async()=>{
 const f=fake();let clock=0;const original=f.client.command;
 f.client.command=async tokens=>{const out=await original(tokens);if(tokens[0]==='snapshot'&&tokens.includes('-i'))clock=1500;return out;};
 const result=await run(f,req(),{now:()=>clock});
 assert.equal(result.status,'observed');assert.ok(result.snapshot);assert.equal(result.truncated,true);assert.deepEqual(result.candidates,[]);
 assert.ok(!f.calls.some(x=>x[0]==='cli'&&x[1][0]==='get'));
});

test('standard Chromium CSS validation refuses Playwright-only selector extensions before CLI',async()=>{
 const f=fake();const request=req();request.steps.push({click:'button:text("Save")'});const result=await run(f,request);
 assert.equal(result.status,'blocked');assert.equal(f.calls.filter(x=>x[0]==='cli').length,0);
 assert.ok(f.calls.some(x=>x[0]==='css'&&x[1]==='DOM.querySelector'));assert.ok(f.calls.some(x=>x[0]==='css.detach'));
});

test('a late popup denial during cleanup cannot return an observed snapshot',async()=>{
 const f=fake(),close=f.context.close;f.context.close=async()=>{f.context.emit('page',{close:async()=>{}});await close();};
 const result=await run(f);assert.equal(result.status,'blocked');assert.equal(result.snapshot,'');assert.deepEqual(result.candidates,[]);assert.deepEqual(result.content,{text:'',truncated:false});
});

test('the interactive part is a plain -i snapshot and the content part shows what the page displays after the steps',async()=>{
 const f=fake();const result=await run(f);
 assert.equal(result.status,'observed');
 const snapshots=f.calls.filter(x=>x[0]==='cli'&&x[1][0]==='snapshot').map(x=>x[1]);
 assert.deepEqual(snapshots,[['snapshot','-i'],['snapshot','-c']]);
 assert.deepEqual(result.content,{text:'- main\n  - status\n    - StaticText "Order for widget placed"',truncated:false});
 assert.equal(result.truncated,false);
});
test('the content part has its own cap and its truncation is explicit, apart from the interactive flag',async()=>{
 const result=await run(fake({content:'y'.repeat(9000)}));
 assert.equal(result.status,'observed');assert.equal(result.content.text.length,8000);assert.equal(result.content.truncated,true);assert.equal(result.truncated,false);
});
test('a content snapshot too large for the CLI output bound keeps the interactive observation and says content was cut',async()=>{
 const result=await run(fake({contentError:Object.assign(new Error('PRIVATE'),{status:'failed'})}));
 assert.equal(result.status,'observed');assert.ok(result.snapshot);assert.equal(result.candidates.length,1);assert.deepEqual(result.content,{text:'',truncated:true});
});
test('the content snapshot asks the CLI for a larger output bound than ordinary commands',async()=>{
 const f=fake();const seen=[];const original=f.client.command;f.client.command=async(tokens,options)=>{seen.push([tokens,options]);return original(tokens,options);};
 await run(f);
 const content=seen.find(([tokens])=>tokens[0]==='snapshot'&&tokens[1]==='-c');assert.ok(content[1].maxBytes>131072);
 assert.ok(seen.filter(([tokens])=>!(tokens[0]==='snapshot'&&tokens[1]==='-c')).every(([,options])=>options.maxBytes===undefined));
});
test('a failed exploration never returns page content',async()=>{
 const result=await run(fake({failure:2}));assert.equal(result.status,'timeout');assert.deepEqual(result.content,{text:'',truncated:false});
});
test('without time for it the content part is skipped and flagged rather than risking the observation',async()=>{
 const f=fake();let clock=0;const original=f.client.command;
 f.client.command=async tokens=>{const out=await original(tokens);if(tokens[0]==='snapshot'&&tokens.includes('-i'))clock=1500;return out;};
 const result=await run(f,req(),{now:()=>clock});
 assert.equal(result.status,'observed');assert.deepEqual(result.content,{text:'',truncated:true});
 assert.ok(!f.calls.some(x=>x[0]==='cli'&&x[1][0]==='snapshot'&&x[1][1]==='-c'));
});

test('exploration masks the account email in every page it opens, before the page exists',async()=>{
 const values=['QA.Synthetic@Example.test','qa.synthetic@example.test','QA.SYNTHETIC@EXAMPLE.TEST','QA.Synthetic','qa.synthetic','QA.SYNTHETIC'];
 const f=fake();const result=await run(f,req(),{privacyMask:values});
 assert.equal(result.status,'observed');
 const init=f.calls.find(x=>x[0]==='init');
 assert.equal(init[1],'function');assert.deepEqual(init[2].values,values);assert.equal(init[2].text,'••••••');
 assert.ok(f.calls.findIndex(x=>x[0]==='init')<f.calls.findIndex(x=>x[0]==='page'));
 assert.ok(f.calls.findIndex(x=>x[0]==='init')<f.calls.findIndex(x=>x[0]==='route'),'before the guard routes and the first navigation');
});
test('exploration without a privacy mask installs no init script, and refuses a malformed one',async()=>{
 const f=fake();assert.equal((await run(f)).status,'observed');assert.ok(!f.calls.some(x=>x[0]==='init'));
 const g=fake();assert.notEqual((await run(g,req(),{privacyMask:['a\nb']})).status,'observed');assert.ok(!g.calls.some(x=>x[0]==='page'));
});
// The text is masked before it is cut to its bound: a cut never splits an email the mask would no longer match, and the
// longer marker never pushes a field past the bound the cell's schema holds it to.
test('exploration masks before it cuts the snapshot, the content and a name to their bounds',async()=>{
 const email='qa.synthetic@example.test',values=[email,'qa.synthetic'];
 const near=(n)=>'x'.repeat(n)+' '+email+' tail';
 const f=fake({content:near(8000-1-12)});
 const original=f.client.command;
 f.client.command=async tokens=>{
  if(tokens[0]==='snapshot'&&tokens.includes('-i')){await original(tokens);return {snapshot:near(8000-1-12),refs:{e1:{role:'link',name:'y'.repeat(256-1-6)+' '+email}}};}
  if(tokens[0]==='get'&&tokens[1]==='attr'){await original(tokens);return {value:tokens[3]==='data-testid'?'profile':null};}
  return original(tokens);
 };
 const result=await run(f,req(),{privacyMask:values});
 assert.equal(result.status,'observed');
 assert.ok(!/qa\.s|qa\.synthetic|example\.t/i.test(JSON.stringify(result)),JSON.stringify(result).slice(-400));
 assert.ok(result.snapshot.length<=8000&&result.content.text.length<=8000&&result.candidates[0].name.length<=256,
  JSON.stringify([result.snapshot.length,result.content.text.length,result.candidates[0].name.length]));
 assert.equal(result.truncated,true);assert.equal(result.content.truncated,true);
});
// The page mask covers what paints, not what the page holds: what the CLI reads back is masked before it leaves.
test('exploration masks the account values in the text it reads back, and drops a candidate whose selector holds the email',async()=>{
 const values=['QA.Synthetic@Example.test','qa.synthetic@example.test','QA.SYNTHETIC@EXAMPLE.TEST','QA.Synthetic','qa.synthetic','QA.SYNTHETIC'];
 const f=fake({content:'- main\n  - StaticText "Signed in as qa.synthetic@example.test"\n  - StaticText "Hello QA.Synthetic"'});
 const original=f.client.command;
 f.client.command=async tokens=>{
  if(tokens[0]==='snapshot'&&tokens.includes('-i')){await original(tokens);return {snapshot:'- link "QA.Synthetic@Example.test" [ref=e1]\n- button "Hello QA.Synthetic" [ref=e2]',refs:{e1:{role:'link',name:'QA.Synthetic@Example.test'},e2:{role:'button',name:'Hello QA.Synthetic'}}};}
  if(tokens[0]==='get'&&tokens[1]==='attr'){await original(tokens);return {value:tokens[3]==='data-testid'?(tokens[2]==='@e1'?'user-qa.synthetic@example.test':'greet'):null};}
  return original(tokens);
 };
 const result=await run(f,req(),{privacyMask:values});
 assert.equal(result.status,'observed');
 assert.ok(!/qa\.synthetic/i.test(JSON.stringify(result)),JSON.stringify(result));
 assert.deepEqual(result.candidates.map(c=>c.selector),['[data-testid="greet"]']);
 assert.equal(result.candidates[0].name,'Hello [redacted:login]');
 assert.equal(result.truncated,true);
});
// The sign-in and the replay act on a page through Playwright, open shadow roots included; the CLI does not look there.
function withPage(act){
 const f=fake();const did=(kind,...rest)=>{f.calls.push(['page.'+kind,...rest]);return act?.(f,kind)};
 f.page.locator=selector=>({count:async()=>1,first:()=>Object.fromEntries(['waitFor','click','fill','selectOption'].map(kind=>[kind,async(...args)=>did(kind,selector,...args)]))});
 f.page.keyboard={press:async key=>did('press',key)};return f;
}
const ACTIONS=[['click',{click:'#name'},['#name']],['fill',{fill:['#name','--config evil']},['#name','--config evil']],['selectOption',{select:['#name','b']},['#name','b']],['press',{press:'Enter'},['Enter']],['waitFor',{waitFor:'#name'},['#name']]];
const acting=step=>({...req(),steps:[{goto:'/'},step]});
for(const [kind,step,given] of ACTIONS){
 test(`${kind} acts on the page, as the sign-in and the replay do, never through the CLI`,async()=>{
  const f=withPage();const result=await run(f,acting(step));
  assert.equal(result.status,'observed');assert.equal(result.actionsCompleted,2);
  const call=f.calls.find(x=>x[0]==='page.'+kind);assert.ok(call,'the page was not asked');
  assert.deepEqual(call.slice(1,1+given.length),given);
  if(kind!=='press'){const {timeout}=call.at(-1);assert.ok(timeout>0&&timeout<=3000);}
  if(kind==='waitFor')assert.equal(call.at(-1).state,'visible');
  assert.deepEqual(f.calls.filter(x=>x[0]==='cli').map(x=>x[1][0]).filter(x=>!['open','snapshot','get','close'].includes(x)),[]);
 });
 test(`${kind} that fails ends the exploration, with nothing of the error`,async()=>{
  for(const [name,status] of [['TimeoutError','timeout'],['Error','failed']]){
   const result=await run(withPage(()=>{const e=new Error('PRIVATE page');e.name=name;throw e}),acting(step));
   assert.equal(result.status,status);assert.equal(result.actionsCompleted,1);assert.equal(result.snapshot,'');assert.ok(!JSON.stringify(result).includes('PRIVATE'));
  }
 });
 test(`a request the guard refuses ends ${kind} at once, as blocked`,async()=>{
  let refuse;const f=withPage(async()=>{await refuse();return new Promise(()=>{})});
  const route=f.context.route;f.context.route=async(pattern,handler)=>{refuse=()=>handler({request:()=>({url:()=>'http://other.kody.internal:3000/leak',frame:()=>({page:()=>f.page})}),abort:async()=>{},fetch:async()=>{},fulfill:async()=>{}});return route(pattern,handler)};
  const started=performance.now();const result=await run(f,acting(step));
  assert.equal(result.status,'blocked');assert.equal(result.actionsCompleted,1);assert.ok(performance.now()-started<2000);
 });
 test(`a page opened during ${kind} is refused`,async()=>{
  const f=withPage(x=>{x.browser.newBrowserCDPSession=async()=>({send:async m=>m==='Target.getBrowserContexts'?{browserContextIds:['ctx']}:{targetInfos:[0,1].map(n=>({type:'page',targetId:'page'+n,browserContextId:'ctx'}))},detach:async()=>{}})});
  assert.equal((await run(f,acting(step))).status,'blocked');
 });
}
for(const [kind,step] of ACTIONS)test(`${kind} never plays once a request was refused before it`,async()=>{
 let refuse,opened=false,refused=false;const f=withPage();
 const route=f.context.route;f.context.route=async(pattern,handler)=>{refuse=()=>handler({request:()=>({url:()=>'http://other.kody.internal:3000/leak',frame:()=>({page:()=>f.page})}),abort:async()=>{},fetch:async()=>{},fulfill:async()=>{}});return route(pattern,handler)};
 const command=f.client.command;f.client.command=async(...a)=>{const out=await command(...a);if(a[0][0]==='open')opened=true;return out};
 // The refusal lands while the page list before the step is read: two reads follow the opening, the second is the step's own.
 let reads=0;const session=f.browser.newBrowserCDPSession;f.browser.newBrowserCDPSession=async()=>{const s=await session();return {...s,send:async m=>{if(opened&&m==='Target.getTargets'&&++reads===2){refused=true;await refuse().catch(()=>{});}return s.send(m)}}};
 const result=await run(f,acting(step));
 assert.ok(refused);assert.equal(result.status,'blocked');assert.equal(result.actionsCompleted,1);
 assert.ok(!f.calls.some(x=>x[0]==='page.'+kind),'the step played');
});
test('a candidate is unique on the page as the replay sees it, open shadow roots included',async()=>{
 for(const [there,promoted] of [[1,1],[2,0],[0,0]]){
  const f=fake();f.page.locator=selector=>({count:async()=>{f.calls.push(['page.count',selector]);return there},first:()=>({fill:async()=>{}})});
  const result=await run(f);
  assert.equal(result.status,'observed');assert.equal(result.candidates.length,promoted);
  assert.ok(f.calls.some(x=>x[0]==='page.count'&&x[1]==='[data-testid="name-field"]'));
  assert.ok(!f.calls.some(x=>x[0]==='cli'&&x[1][0]==='get'&&x[1][1]==='count'));
 }
});
