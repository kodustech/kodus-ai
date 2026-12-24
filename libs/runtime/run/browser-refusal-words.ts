import type { BrowserRefusal } from '@libs/runtime/contracts/enums';

/**
 * Why a browser probe could not play, as the PR comment and the Run page say it, from the closed category the cell named
 * (BROWSER_REFUSALS): `what` is a sentence without its full stop, `fix` what the developer can do, `count` a short phrase for
 * the check summary. Fixed text per category: no URL, header or body of the app ever goes into it.
 */
export const BROWSER_REFUSAL_WORDS: Record<BrowserRefusal, { what: string; fix: string; count: string }> = {
    foreign_host: {
        what: 'The page called a service that is not part of this environment',
        fix: 'Add that service to the recipe so it boots with the app, or have the page call a service the environment runs, then run again.',
        count: 'it called a service outside this environment',
    },
    service_https: {
        what: 'The page needs https, and this environment serves the app over http',
        fix: 'Let the app run over http in the environment (turn off its https redirect or secure-only mode there), then run again.',
        count: 'it needs https',
    },
    credentialed_url: {
        what: 'The page called a URL that carries a username or password',
        fix: 'Send credentials in a header or a cookie instead of the URL, then run again.',
        count: 'it called a URL with credentials',
    },
    foreign_page: {
        what: 'The page opened a popup or another window, which a probe cannot follow',
        fix: 'Test the flow that stays in one window, or have the environment open it in the same window.',
        count: 'it opened another window',
    },
    websocket: {
        what: 'The page opened a WebSocket to another origin',
        fix: 'Point the socket at the app itself in this environment, or turn it off there, then run again.',
        count: 'it opened a WebSocket to another origin',
    },
    redirect: {
        what: 'A service answered the page with a redirect, which a probe does not follow',
        fix: 'Probe the path the redirect leads to instead of the redirecting one.',
        count: 'a service redirected it',
    },
    oversized: {
        what: 'A request or an answer was larger than a probe may carry',
        fix: 'Probe a lighter page or a smaller data set.',
        count: 'a request or answer was too large',
    },
    upstream_failed: {
        what: 'The page itself failed to load or took too long to answer',
        fix: 'Check that the service is healthy in the environment, then run again.',
        count: 'the page failed to load or timed out',
    },
    late_request: {
        what: 'The page kept calling services after the probe had finished',
        fix: 'Stop the page polling or its timers in the environment, or probe a page that settles.',
        count: 'the page kept calling after the probe ended',
    },
    login_redirect: {
        what: 'The app redirected the page to a login route (or its own router showed a login screen), so the probe needs a signed-in session',
        fix: 'Browser probes cannot sign in yet: seed the environment so the page opens without a login (a development sign-in bypass), or test a public page.',
        count: 'the app sent it to a login',
    },
    network_other: {
        what: 'The browser network policy stopped the page for a reason not listed here',
        fix: 'Open the Run details; if it repeats, tell Kodus support: nothing to change on your side.',
        count: 'its network was stopped',
    },
    target_not_exposed: {
        what: 'The recipe exposes no http service for the page the probe opens',
        fix: 'Add the service to services.expose in the recipe, then run again.',
        count: 'no http service is exposed',
    },
    probe_refused: {
        what: 'Kody refused the probe steps before the browser started',
        fix: 'Run again; if it repeats, the check Kody planned is invalid: nothing to change on your side, tell Kodus support.',
        count: 'its steps were refused',
    },
    runner_unavailable: {
        what: 'The browser runner was unavailable on the host',
        fix: "Run again; if it repeats, tell Kodus support: the browser is on Kodus's side.",
        count: 'the browser runner was unavailable',
    },
    runner_crashed: {
        what: 'The browser runner crashed while it played the page',
        fix: 'Run again; a page that uses a lot of memory may need a lighter path.',
        count: 'the browser runner crashed',
    },
    deadline: {
        what: 'The page did not finish within the probe time limit',
        fix: 'Probe a faster page or a smaller flow, or check that the app answers quickly in the environment.',
        count: 'it ran past its time limit',
    },
};
