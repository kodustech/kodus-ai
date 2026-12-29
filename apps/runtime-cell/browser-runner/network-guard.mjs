// Shared observer network policy. A denial is not an application measurement.
// Install before creating/navigating the owned page; bind it before any action.
import {JobError} from './steps.mjs';
import {checkNetwork,loopbackRoute,routedService} from './service-routes.mjs';
/**
 * Why a round was denied, as a closed category: the message and the category never carry the URL, query, header or body of the
 * page (the app's data). foreign_host: a host that is not a claim service; service_https: https to the app's own host or
 * machine (the claim serves http); credentialed_url; foreign_page: a request of a page or popup the round does not own;
 * websocket: to another origin; redirect; oversized: a header, body or post past its bound; upstream_failed: the service
 * failed or timed out on the page's top-level document (a subresource that fails, times out or is still pending at the
 * fence is aborted and counted instead, SUBRESOURCE_OUTCOMES); late_request: after the round's fence; login_redirect: the app redirected the page itself to a login
 * route (read from the path of the Location alone); network_other: none of these.
 */
export const NETWORK_DENIAL_CATEGORIES=['foreign_host','service_https','credentialed_url','foreign_page','websocket','redirect','oversized','upstream_failed','late_request','login_redirect','network_other'];
export class NetworkPolicyError extends JobError {
    constructor(category){super('browser network policy refused');this.category=NETWORK_DENIAL_CATEGORIES.includes(category)?category:'network_other';}
}
/** The runner's exit status for a denial: 20 plus the category's place in the list (the cell maps it back, drivers/dockergvisor/browser.go). */
export const networkDenialExit=error=>error instanceof NetworkPolicyError?20+NETWORK_DENIAL_CATEGORIES.indexOf(error.category):undefined;
const LOGIN_PATH=/(^|\/)(log-?in|sign-?in|sso|auth)(\/|$)/i;
/** A page (navigation) the app redirected to a login route: judged by the Location's path alone, which is never kept. */
function redirectsToLogin(req,headers,base){
    if(!req.isNavigationRequest?.()||!headers.location)return false;
    try{return LOGIN_PATH.test(new URL(headers.location,base).pathname);}catch{return false;}
}
/**
 * A page that ended on a login wall, as a single-page app shows it (its router, no HTTP redirect): the final URL's path is a
 * login route, or a password input is visible. Only the verdict leaves: neither the URL nor any text is read out.
 */
export async function onLoginWall(page){
    try{if(LOGIN_PATH.test(new URL(page.url()).pathname))return true;}catch{/* no readable URL: the password input decides */}
    try{return await page.locator('input[type=password]').first().isVisible();}catch{return false;}
}
/** The page's own machine. 0.0.0.0 is where a server listens, and a page built from that same setting calls it (a firebase.json's emulator host): the browser goes to its own machine. */
const LOOPBACK=new Set(['127.0.0.1','localhost','[::1]','0.0.0.0']);
/** Why a request that is not the app's service was denied. Reads the URL's parts, keeps none. */
function denialOfRequest(url,app,network,{fenced,denied,owned,ownPage}){
    if(fenced||denied)return 'late_request';
    if(!owned||!ownPage)return 'foreign_page';
    if(url.username||url.password)return 'credentialed_url';
    const host=url.hostname.toLowerCase();
    return url.protocol==='https:'&&(host===app.hostname.toLowerCase()||LOOPBACK.has(host)||routedService(network,host)!==undefined)?'service_https':'foreign_host';
}
/**
 * How long one request of the page may take upstream. Past it the top-level document denies the round; a subresource is
 * aborted and counted (timed_out). Long-lived requests (an EventSource, a streaming or long-poll fetch/xhr such as a
 * Firestore listener) get the same bound on purpose: route.fetch buffers the whole body before it can fulfill, so waiting
 * longer never streams anything to the page, it only holds the round. Aborted, the page's client sees a failed request
 * and retries or falls back, as it does on a flaky network, and the probe's own steps decide.
 * The clock runs while the request waits its turn in the runner, not only upstream: a page that asks for hundreds of
 * scripts at once, on the runner's few CPUs under gVisor, has some answered after several seconds, and a script cut leaves
 * the page without its code (a sign-in that never ends). It stays under GOTO_TIMEOUT_MS (steps.mjs), so one subresource
 * that never answers cannot spend the whole navigation.
 */
export const UPSTREAM_TIMEOUT_MS=10_000;
/**
 * The same bound for what does not hold the navigation: a call of the page's script, and anything asked for after the
 * page's load event. A dashboard just signed in asks its cold backends for dozens of answers at once and the last came
 * after 10 s; cut, a feature flag reads as off on one side only, and a missing chunk leaves the sign-in without an end.
 */
export const LATE_UPSTREAM_TIMEOUT_MS=25_000;
/** How long the end of a round waits for a request still in flight (run-job.mjs drain): a polling page never holds it longer. */
export const DRAIN_TIMEOUT_MS=3000;
/**
 * The one exception to the bound above: a GET of the page's script (fetch, xhr, EventSource) to the claim's OWN services
 * is streamed (route.continue to the claim target) instead of buffered and cut. A Firestore listener holds its channel
 * open until data comes; cut at 3 s, the page never receives any data and every round of such an app is inconclusive.
 * Only a request whose target is a claim service is streamed (serviceURL: never an external host), never the page's own
 * navigation, a frame's document, a script or style, or a request with a body. Chromium follows a redirect of a streamed
 * request without asking the route again, so its response is checked when it comes: a 3xx or oversized headers still
 * deny the round (the hop is inside the claim: foreign names do not resolve in the runner). Its body is bounded by the
 * runner's memory, not 8 MiB. A streamed request is left out of the network measurement, like a tolerated subresource.
 */
export const STREAMED_TYPES=new Set(['fetch','xhr','eventsource']);
/** What happened to a subresource the guard aborted without a denial. */
export const SUBRESOURCE_OUTCOMES=['failed','timed_out','pending_at_fence'];
/** The resource types counted, by Playwright's resourceType(); any other is counted as other. */
export const SUBRESOURCE_TYPES=['document','xhr','fetch','eventsource','websocket','script','stylesheet','image','font','other'];
const typeOf=req=>{let t;try{t=req.resourceType?.();}catch{}return SUBRESOURCE_TYPES.includes(t)?t:'other';};
/** The page's own top-level document: a navigation of the main frame. Anything else is a subresource. */
const topDocument=(req)=>{try{return !!req.isNavigationRequest?.()&&!req.frame().parentFrame?.();}catch{return true;}};
/** A request the guard streams to the claim (STREAMED_TYPES): the page's own GET, never a navigation or a body. */
const streamed=req=>{try{return !req.isNavigationRequest?.()&&STREAMED_TYPES.has(typeOf(req))&&req.method?.()==='GET'&&!(req.postDataBuffer?.()?.length);}catch{return false;}};
/** A request of the page's script, which its load event does not wait for. */
const scripted=req=>['fetch','xhr'].includes(typeOf(req));
const timedOut=e=>e?.name==='TimeoutError'||/timeout/i.test(String(e?.message??''));
const SOCKET_SCHEME={'http:':'ws:','https:':'wss:'};
export function sameOriginSocket(raw,app){
    let url;try{url=new URL(raw);}catch{return false;}
    return url.protocol===SOCKET_SCHEME[app.protocol]&&url.host===app.host&&!url.username&&!url.password;
}
// Names that resolve inside a network, never on the public internet: a host under one may be the app's own backend.
const PRIVATE_SUFFIX=new Set(['internal','local','localhost','test','lan','home','arpa','corp','intranet','localdomain']);
/**
 * A public third-party host (a CDN, a tag manager, a pixel): a dotted name under a public suffix, not an IP literal,
 * not the app's own host. Its request is aborted and the round goes on: nothing leaves the claim either way, and a
 * page is measured as it renders without the internet. Anything else may be the app's own backend, so it ends the round.
 */
export function publicThirdParty(url,app){
    const host=url.hostname.toLowerCase();
    if(host===app.hostname.toLowerCase()||host.startsWith('[')||!host.includes('.')||url.username||url.password)return false;
    const tld=host.slice(host.lastIndexOf('.')+1);
    return /^[a-z]{2,63}$/.test(tld)&&!PRIVATE_SUFFIX.has(tld);
}
/**
 * Where a request to the app's own service is fetched, or null for any other. In the claim each service is its own
 * host, so a page calling its own machine (127.0.0.1, localhost, 0.0.0.0: the Firebase emulators, a dev API) or the app's host
 * on another port means the app's service at that port: fetched from it, answered inside the claim.
 */
export function serviceURL(url,app,network={services:{},loopback:{}}){
    if(url.protocol!=='http:'||url.username||url.password)return null;
    const host=url.hostname.toLowerCase(),tail=`${url.pathname}${url.search}`,own=`http://${app.hostname}${url.port?':'+url.port:''}${tail}`;
    if(host===app.hostname.toLowerCase())return own;
    if(LOOPBACK.has(host)){
        const route=loopbackRoute(network,url.port||'80');
        return route?`http://${network.services[route.service]}${route.port===80?'':':'+route.port}${tail}`:own;
    }
    const reachable=routedService(network,host);
    return reachable?`http://${reachable}${url.port?':'+url.port:''}${tail}`:null;
}
/**
 * followRedirects (the sign-in context only, which records nothing): a top-level navigation answered with a 3xx whose
 * Location is the app's own origin becomes a page that refreshes to it, so the browser asks for it next through this
 * same guard (a fulfilled 3xx would be followed without the route). Not a 307 or 308 of a form: it asks for the same post
 * again, which a page that refreshes cannot send. A subresource answered with a redirect is aborted
 * and counted as failed, never followed, without a denial (the sign-in context records nothing). Any other redirect (a
 * top-level one to another host, a loopback name or https, a streamed request) is denied as always; a probe's context
 * never follows one and denies a subresource's.
 */
export async function installNetworkGuard(context,{origin,remaining,network:given,onDenied=()=>{},onBlocked=()=>{},setTimer=setTimeout,clearTimer=clearTimeout,followRedirects=false}){
    const app=new URL(origin);
    if(app.protocol!=='http:'||app.origin!==origin)throw new NetworkPolicyError();
    let network;try{network=checkNetwork(given);}catch{throw new NetworkPolicyError();}
    let owned,loaded=false,denied=false,why,fenced=false,retired=false;const pending=new Set();
    // Subresources aborted without a denial: counts by outcome and type only, never a URL, header or body.
    const counts={},unmeasured=new WeakSet(),inFlight=new Map();
    const tolerate=(req,outcome)=>{const by=counts[outcome]??={};const t=typeOf(req);by[t]=(by[t]??0)+1;unmeasured.add(req);};
    const deny=category=>{if(!denied&&!retired){denied=true;why=category;onDenied(category);}};
    const check=()=>{if(denied)throw new NetworkPolicyError(why);};
    const abort=async route=>{try{await route.abort('blockedbyclient');}catch{}};
    const followed=(req,headers,status)=>{if(!followRedirects||!headers.location||(status>=307&&!['GET','HEAD'].includes(req.method())))return false;try{if(req.isNavigationRequest?.()!==true||req.frame().parentFrame?.())return false;const to=new URL(headers.location,req.url());return to.origin===app.origin&&!to.username&&!to.password;}catch{return false;}};
    // The response of a streamed request is checked when it comes (Chromium follows its redirect without the route).
    const streaming=new WeakSet();
    context.on?.('response',response=>{
        let req;try{req=response.request();}catch{return;}
        if(!streaming.has(req))return;
        let status=0,headers={};try{status=response.status();headers=response.headers();}catch{}
        if(status>=300&&status<400){deny(redirectsToLogin(req,headers,req.url())?'login_redirect':'redirect');return;}
        const headerBytes=Object.entries(headers).reduce((n,[k,v])=>n+k.length+String(v).length,0);
        if(headerBytes>32768)deny('oversized');
    });
    // A WebSocket to the app's own origin (ws for http, wss for https, same
    // host and port) reaches the app, as a dev server's reload channel does;
    // its frames are passed through, never measured or compared. Any other
    // socket, or one before the page is bound or after the fence, is terminal.
    await context.routeWebSocket('**/*',async socket=>{
        if(!denied&&!fenced&&owned&&sameOriginSocket(socket.url?.(),app)){try{socket.connectToServer();return;}catch{}}
        deny(fenced?'late_request':'websocket');try{await socket.close();}catch{}
    });
    const handle=async route=>{
        let response,req,admitted=false;
        if(retired){await abort(route);return;}
        try{
            req=route.request();const url=new URL(req.url());
            const target=serviceURL(url,app,network);
            // A name the claim has a service for is the claim's, never a third party.
            if(!target&&!denied&&!fenced&&owned&&req.frame().page()===owned&&(url.protocol==='http:'||url.protocol==='https:')&&publicThirdParty(url,app)){onBlocked(url.host);await abort(route);return;}
            if(denied||fenced||!owned||req.frame().page()!==owned||!target){deny(denialOfRequest(url,app,network,{fenced,denied,owned,ownPage:req.frame().page()===owned}));await abort(route);return;}
            if((req.postDataBuffer?.()?.length??0)>1024*1024){deny('oversized');await abort(route);return;}
            // A long-lived request to the claim's own service streams (STREAMED_TYPES); every other request is fetched and checked.
            if(!topDocument(req)&&streamed(req)){admitted=true;streaming.add(req);unmeasured.add(req);await route.continue(target===req.url()?{}:{url:target});return;}
            admitted=!topDocument(req);if(admitted)inFlight.set(req,route);else loaded=false;
            const bound=admitted&&(loaded||scripted(req))?LATE_UPSTREAM_TIMEOUT_MS:UPSTREAM_TIMEOUT_MS;
            response=await route.fetch({...(target===req.url()?{}:{url:target}),maxRedirects:0,timeout:Math.max(1,Math.min(bound,remaining()))});
            const headers=response.headers(),headerBytes=Object.entries(headers).reduce((n,[k,v])=>n+k.length+String(v).length,0);
            if(headerBytes>32768||Number(headers['content-length']??0)>8*1024*1024){deny('oversized');await abort(route);return;}
            if(response.status()>=300&&response.status()<400){
                // Chromium follows a fulfilled redirect without the route: the answer becomes a page that refreshes to the
                // Location instead (its cookies kept), so the next hop is a new navigation the guard routes again.
                if(followed(req,headers,response.status())&&!denied){
                    const to=new URL(headers.location,req.url()).href;const kept=Object.fromEntries(Object.entries(headers).filter(([k])=>!['location','content-length','content-type','content-encoding','transfer-encoding'].includes(k.toLowerCase())));
                    await route.fulfill({status:200,headers:{...kept,'content-type':'text/html; charset=utf-8','cache-control':'no-store'},body:`<!doctype html><meta http-equiv="refresh" content="0;url=${to.replace(/[&"<>]/g,c=>`&#${c.charCodeAt(0)};`)}">`});return;
                }
                // The sign-in context records nothing: a subresource answered with a redirect (an avatar behind a blob
                // redirect) is aborted and counted, never followed, and the sign-in goes on. A probe's context denies it.
                if(followRedirects&&admitted&&!denied){tolerate(req,'failed');await abort(route);return;}
                deny(redirectsToLogin(req,headers,req.url())?'login_redirect':'redirect');await abort(route);return;
            }
            // APIRequestContext buffers before these checks. The container's
            // memory ceiling and outer deadline remain the hard body bounds.
            if(response.body&&(await response.body()).length>8*1024*1024){deny('oversized');await abort(route);return;}
            if(denied||(admitted&&!inFlight.has(req))){await abort(route);return;}
            await route.fulfill({response});
        }catch(e){
            // A subresource the fence already aborted was counted there; any other failure of one is counted here.
            if(admitted&&!denied){if(inFlight.has(req))tolerate(req,timedOut(e)?'timed_out':'failed');}
            else deny('upstream_failed');
            await abort(route);
        }
        finally{if(req)inFlight.delete(req);if(response)await response.dispose().catch(()=>{});}
    };
    await context.route('**/*',route=>{const task=handle(route);pending.add(task);task.then(()=>pending.delete(task),()=>{pending.delete(task);deny('upstream_failed');});return task;});
    return {check,
    /**
     * The end of a sign-in context, instead of finish(): what was refused until now still throws, and from here on every
     * request is aborted without a denial. A signed-in app keeps calling its API (polling, a listener) until the context
     * closes, and nothing of this context is measured or kept but the state already read.
     */
    retire(){check();retired=true;},
    async finish(){
        // Fence before waiting: queued callbacks can never start new upstreams.
        // A result is returned only after all admitted callbacks settled.
        fenced=true;check();if(!pending.size)return;
        // Past a second, a subresource still in flight (a long-poll, a stream) is aborted and counted; anything else
        // pending (the top-level document) ends the round as before.
        let timer,expired=false;const timeout=new Promise(resolve=>{timer=setTimer(()=>{expired=true;resolve();},1000);});
        try{
            while(pending.size&&!denied&&!expired)await Promise.race([Promise.allSettled([...pending]),timeout]);
            if(expired&&pending.size&&!denied){
                const held=[...inFlight];inFlight.clear();
                for(const [req,route] of held){tolerate(req,'pending_at_fence');await abort(route);}
                if(pending.size>held.length)deny('upstream_failed');
            }
            check();
        }
        finally{clearTimer(timer);}
    },subresources(){return JSON.parse(JSON.stringify(counts));},
    /** A request the guard aborted without a denial, or a subresource still in flight: not part of the round's network measurement. */
    unmeasured(req){return unmeasured.has(req)||inFlight.has(req);},
    bindPage(page){
        if(owned||!page){deny('foreign_page');check();}
        check();owned=page;page.on?.('load',()=>{loaded=true;});
        context.on('page',other=>{if(other!==owned){deny('foreign_page');Promise.resolve().then(()=>other.close()).catch(()=>{});}});
    }};
}
