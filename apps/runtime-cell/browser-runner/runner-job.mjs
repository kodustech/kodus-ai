import {checkJob,JobError,LOGIN_GRACE_MS} from './steps.mjs';
import {checkExploreRequest} from './explore-job.mjs';
import {checkPrivacyMask} from './privacy-mask.mjs';
import {checkNetwork} from './service-routes.mjs';
import {checkLoginJob} from './login-job.mjs';
import {appOrigin} from './app-host.mjs';
export function parseRunnerJob(raw){
    if(raw?.mode==='login')return checkLoginJob(raw);
    if(raw?.mode!==undefined){
        const keys=Object.keys(raw).filter(k=>k!=='privacyMask').sort().join(',');
        if(raw.mode!=='explore'||!['mode,origin,request','mode,network,origin,request','mode,origin,request,storageState','mode,network,origin,request,storageState'].includes(keys))throw new JobError('invalid runner mode');
        const network=checkNetwork(raw.network);
        if(!appOrigin(raw.origin))throw new JobError('invalid exploration origin');
        const request=checkExploreRequest(raw.request);
        // The values no recorded page may show (the open session's account email), same shape as a replay job's.
        const privacyMask=checkPrivacyMask(raw.privacyMask);if(!privacyMask)throw new JobError('invalid privacy mask');
        const st=raw.storageState;if(st!==undefined&&(!st||typeof st!=='object'||!Array.isArray(st.cookies)||!Array.isArray(st.origins)))throw new JobError('invalid storage state');
        return {mode:'explore',origin:raw.origin,network,request,timeoutMs:request.timeoutMs,...(st?{storageState:st}:{}),...(privacyMask.length?{privacyMask}:{})};
    }
    const job=checkJob(raw);return {mode:'replay',job,timeoutMs:job.timeoutMs};
}

/** When the process ends itself. A replay that signs in first has that time on top (run-job.mjs), or a slow sign-in leaves none to hand the result over. */
export function runnerDeadlineMs(dispatch){return dispatch.timeoutMs+(dispatch.mode==='explore'||dispatch.mode==='login'?10000:20000)+(dispatch.job?.login?LOGIN_GRACE_MS:0);}
