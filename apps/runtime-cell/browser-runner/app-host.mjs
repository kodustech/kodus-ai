// The address a page of the app is opened at, and how Chromium reaches it (internal/browser AppHost and DialHost are the
// cell's side of the same two names).
//
// APP_HOST ends in .localhost because Chromium treats plain http there as a secure context, as on a developer's machine:
// on any other http name `crypto.randomUUID`, `crypto.subtle`, the clipboard and Secure cookies are missing, and an app
// that works for its developers breaks only here. It is not `localhost` itself: a page calling `localhost:<port>` means a
// published port of its environment (service-routes.mjs), which may be another service on the app's own port.
//
// Chromium answers every .localhost name with its own loopback before it reads /etc/hosts, so the name is mapped to
// DIAL_HOST, an /etc/hosts line of this container for the same address. Every other name stays unresolvable.
export const APP_HOST='app.localhost';
export const DIAL_HOST='app.kody.internal';

export const resolverRules=`--host-resolver-rules=MAP ${APP_HOST} ${DIAL_HOST}, MAP * ~NOTFOUND, EXCLUDE ${DIAL_HOST}`;

/**
 * Local Network Access asks a person before a page may call a private address, and nobody answers here: a request the
 * guard streams (network-guard.mjs STREAMED_TYPES) to a claim service was blocked by the browser. Which hosts a page may
 * reach is the guard's rule and the resolver's, never this prompt. Chromium reads one --disable-features only, so each
 * launch passes its whole list here.
 */
export const disabledFeatures=(...features)=>`--disable-features=${[...features,'LocalNetworkAccessChecks'].join(',')}`;

/** The origin of a job, checked: plain http on APP_HOST and nothing else, or undefined. */
export function appOrigin(raw){
    let url;try{url=new URL(raw);}catch{return undefined;}
    return url.protocol==='http:'&&url.hostname===APP_HOST&&url.origin===raw?url:undefined;
}
