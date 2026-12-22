// The services of the page's own environment, as the cell sends them in the job (internal/browser network.go keeps the
// same rules). A closed map: a compose service name to the name this container reaches it by, and a loopback port to the
// service port that answers it. Nothing here resolves a name; the guard fetches a routed request from the reachable name
// and every other host stays terminal.
import {JobError} from './steps.mjs';

/** The suffix the cell gives each service in this container (--add-host <service>.svc.kody.internal:<ip>). */
export const SERVICE_SUFFIX='svc.kody.internal';
export const MAX_SERVICES=64;
export const MAX_LOOPBACK=64;
const NAME=/^[a-z0-9][a-z0-9_.-]{0,62}$/;
const PORT_KEY=/^[1-9][0-9]{0,4}$/;
const isPort=value=>Number.isInteger(value)&&value>=1&&value<=65535;
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const bad=()=>new JobError('invalid service network');

/** The name this container reaches a service by. */
export const reachableName=service=>`${service}.${SERVICE_SUFFIX}`;

/**
 * The job's network, checked: services (name to reachable name) and loopback (port to {service, port}), both bounded,
 * names a lowercase label, ports 1-65535, the reachable name exactly the service's under the cell's suffix, every
 * loopback target a listed service. No network is the closed empty one. Throws JobError; returns plain data.
 */
export function checkNetwork(raw){
    if(raw===undefined)return {services:{},loopback:{}};
    if(!plain(raw)||Object.keys(raw).some(key=>key!=='services'&&key!=='loopback'))throw bad();
    const services={},loopback={};
    if(!plain(raw.services))throw bad();
    const names=Object.keys(raw.services);
    if(names.length>MAX_SERVICES)throw bad();
    for(const name of names){
        if(!NAME.test(name)||raw.services[name]!==reachableName(name))throw bad();
        services[name]=raw.services[name];
    }
    if(raw.loopback!==undefined){
        if(!plain(raw.loopback))throw bad();
        const ports=Object.keys(raw.loopback);
        if(ports.length>MAX_LOOPBACK)throw bad();
        for(const key of ports){
            const route=raw.loopback[key];
            if(!PORT_KEY.test(key)||!isPort(Number(key))||!plain(route)||Object.keys(route).sort().join(',')!=='port,service')throw bad();
            if(typeof route.service!=='string'||!Object.hasOwn(services,route.service)||!isPort(route.port))throw bad();
            loopback[key]={service:route.service,port:route.port};
        }
    }
    return {services,loopback};
}

/** The reachable name of a service the claim has by that (lowercase) name, else undefined. */
export const routedService=(network,name)=>Object.hasOwn(network.services,name)?network.services[name]:undefined;

/** Where the page's own machine answers on that port: {service, port}, else undefined (the target service answers). */
export const loopbackRoute=(network,port)=>Object.hasOwn(network.loopback,port)?network.loopback[port]:undefined;
