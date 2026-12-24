import assert from 'node:assert/strict';
import {test} from 'node:test';
import {JobError} from './steps.mjs';
const impl=await import('./service-routes.mjs').catch(()=>({}));
const ok={services:{api:'api.svc.kody.internal',db_1:'db_1.svc.kody.internal'},loopback:{8080:{service:'api',port:3000}}};
test('no network is the closed empty one',()=>{
 assert.equal(typeof impl.checkNetwork,'function','service routes are not implemented');
 assert.deepEqual(impl.checkNetwork(undefined),{services:{},loopback:{}});
});
test('a closed map of services and loopback ports is accepted as sent',()=>{
 assert.deepEqual(impl.checkNetwork(ok),ok);
 assert.deepEqual(impl.checkNetwork({services:{}}),{services:{},loopback:{}});
});
test('the reachable name is the service name under the cell\'s suffix and nothing else',()=>{
 assert.equal(impl.reachableName('api'),'api.svc.kody.internal');
 for(const services of[{api:'api.example.com'},{api:'app.kody.internal'},{api:'other.svc.kody.internal'},{api:'127.0.0.1'},{api:7}])assert.throws(()=>impl.checkNetwork({services}),JobError,JSON.stringify(services));
});
test('refuses what is not a closed map',()=>{
 const bad=[null,[],'x',{services:[]},{services:null},{services:'x'},{extra:1},{services:{},loopback:[]},{services:{},loopback:null},{services:{},loopback:{8080:'api'}},
  {services:{api:'api.svc.kody.internal'},loopback:{8080:{service:'api'}}},
  {services:{api:'api.svc.kody.internal'},loopback:{8080:{service:'api',port:3000,extra:1}}},
  {services:{api:'api.svc.kody.internal'},loopback:{8080:{service:'ghost',port:3000}}},
  {services:{api:'api.svc.kody.internal'},loopback:{8080:{service:'api',port:0}}},
  {services:{api:'api.svc.kody.internal'},loopback:{8080:{service:'api',port:65536}}},
  {services:{api:'api.svc.kody.internal'},loopback:{8080:{service:'api',port:'3000'}}},
  {services:{api:'api.svc.kody.internal'},loopback:{8080:{service:'api',port:30.5}}},
  {services:{api:'api.svc.kody.internal'},loopback:{0:{service:'api',port:3000}}},
  {services:{api:'api.svc.kody.internal'},loopback:{65536:{service:'api',port:3000}}},
  {services:{api:'api.svc.kody.internal'},loopback:{'08080':{service:'api',port:3000}}},
  {services:{api:'api.svc.kody.internal'},loopback:{'80 80':{service:'api',port:3000}}}];
 for(const network of bad)assert.throws(()=>impl.checkNetwork(network),JobError,JSON.stringify(network));
});
test('service names are lowercase labels of at most 63 characters',()=>{
 for(const name of['','API','-api','.api','api/x','api:80','a b','a'.repeat(64),'api@x','é'])assert.throws(()=>impl.checkNetwork({services:{[name]:name+'.svc.kody.internal'}}),JobError,name);
 for(const name of['a','api','api-2','db_1','web.v2','0abc','a'.repeat(63)])assert.deepEqual(impl.checkNetwork({services:{[name]:name+'.svc.kody.internal'}}).services,{[name]:name+'.svc.kody.internal'});
});
test('the maps are bounded',()=>{
 const services=n=>Object.fromEntries(Array.from({length:n},(_,i)=>['s'+i,'s'+i+'.svc.kody.internal']));
 assert.equal(Object.keys(impl.checkNetwork({services:services(64)}).services).length,64);
 assert.throws(()=>impl.checkNetwork({services:services(65)}),JobError);
 const loopback=n=>Object.fromEntries(Array.from({length:n},(_,i)=>[String(1000+i),{service:'s0',port:3000}]));
 assert.equal(Object.keys(impl.checkNetwork({services:services(1),loopback:loopback(64)}).loopback).length,64);
 assert.throws(()=>impl.checkNetwork({services:services(1),loopback:loopback(65)}),JobError);
});
test('a prototype key never becomes a route',()=>{
 for(const name of['__proto__','constructor','toString'])assert.equal(impl.routedService(impl.checkNetwork({services:{api:'api.svc.kody.internal'}}),name),undefined,name);
 assert.equal(impl.routedService(impl.checkNetwork({services:{api:'api.svc.kody.internal'}}),'api'),'api.svc.kody.internal');
 assert.equal(impl.loopbackRoute(impl.checkNetwork({services:{}}),'constructor'),undefined);
 assert.throws(()=>impl.checkNetwork(JSON.parse('{"services":{"__proto__":"__proto__.svc.kody.internal"}}')),JobError);
});
