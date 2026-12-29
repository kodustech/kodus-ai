import assert from 'node:assert/strict';
import {test} from 'node:test';
const impl=await import('./runner-job.mjs').catch(()=>({}));
const input=()=>({mode:'explore',origin:'http://app.localhost:3000',request:{steps:[{goto:'/'}],viewport:{width:640,height:480},timeoutMs:1000}});
test('explore dispatch accepts only its distinct typed job and derives its deadline',()=>{
 assert.equal(typeof impl.parseRunnerJob,'function','explore dispatch is not implemented');
 const parsed=impl.parseRunnerJob(input());assert.equal(parsed.mode,'explore');assert.equal(parsed.timeoutMs,1000);assert.deepEqual(parsed.request,input().request);
 for(const changed of [{...input(),provider:'external'},{...input(),origin:'http://evil.example'},{...input(),mode:'chat'},{...input(),request:{...input().request,model:'x'}}]) assert.throws(()=>impl.parseRunnerJob(changed));
});
const network={services:{api:'api.svc.kody.internal'},loopback:{8080:{service:'api',port:3000}}};
test('explore dispatch carries the claim\'s services, checked, and none is the empty network',()=>{
 assert.deepEqual(impl.parseRunnerJob(input()).network,{services:{},loopback:{}});
 assert.deepEqual(impl.parseRunnerJob({...input(),network}).network,network);
 for(const bad of[{services:{api:'api.example.com'}},{services:{}, loopback:{8080:{service:'ghost',port:1}}},null,[],{extra:1}])assert.throws(()=>impl.parseRunnerJob({...input(),network:bad}),/service network/);
});
test('replay dispatch carries the claim\'s services, checked',()=>{
 const job={steps:[{goto:'/'}],origin:'http://app.localhost:3000',viewport:{width:640,height:480},timeoutMs:1000};
 assert.deepEqual(impl.parseRunnerJob({...job,network}).job.network,network);
 assert.deepEqual(impl.parseRunnerJob(job).job.network,{services:{},loopback:{}});
 assert.throws(()=>impl.parseRunnerJob({...job,network:{services:{api:'x'}}}),/service network/);
});
test('legacy replay dispatch remains its old closed browser job',()=>{
 assert.equal(typeof impl.parseRunnerJob,'function');
 const job={steps:[{goto:'/'}],origin:'http://app.localhost:3000',viewport:{width:640,height:480},timeoutMs:1000};
 const parsed=impl.parseRunnerJob(job);assert.equal(parsed.mode,'replay');assert.equal(parsed.timeoutMs,1000);assert.equal(parsed.job.evidence,'full');
});
test('exploration hard deadline is request plus10s while replay retains20s',()=>{
 assert.equal(impl.runnerDeadlineMs({mode:'explore',timeoutMs:30000}),40000);
 assert.equal(impl.runnerDeadlineMs({mode:'replay',timeoutMs:30000}),50000);
 // Seen live: a round that signed in on a slow machine was ended at 50 s, with 60 s of its own to play.
 assert.equal(impl.runnerDeadlineMs({mode:'replay',timeoutMs:30000,job:{login:{}}}),80000);
});

test('explore dispatch carries the privacy mask, checked, beside storageState',()=>{
 const values=['qa@example.test','QA@EXAMPLE.TEST','qa@example.test'.toUpperCase()];
 assert.deepEqual(impl.parseRunnerJob({...input(),privacyMask:values}).privacyMask,['qa@example.test','QA@EXAMPLE.TEST']);
 assert.equal(impl.parseRunnerJob(input()).privacyMask,undefined);
 const st={cookies:[],origins:[]};
 assert.deepEqual(impl.parseRunnerJob({...input(),storageState:st,privacyMask:['a@b.test']}).privacyMask,['a@b.test']);
 for(const bad of ['a@b.test',['a\nb'],[''],[1],Array.from({length:33},(_,i)=>'v'+i)])assert.throws(()=>impl.parseRunnerJob({...input(),privacyMask:bad}),/privacy mask/);
 assert.equal(impl.parseRunnerJob({...input(),privacyMask:Array.from({length:32},(_,i)=>'v'+i)}).privacyMask.length,32);
});
