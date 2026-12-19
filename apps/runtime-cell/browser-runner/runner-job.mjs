import {checkJob,JobError} from './steps.mjs';
import {checkExploreRequest} from './explore-job.mjs';
import {checkNetwork} from './service-routes.mjs';
import {checkLoginJob} from './login-job.mjs';
export function parseRunnerJob(raw){
    if(raw?.mode==='login')return checkLoginJob(raw);
    if(raw?.mode!==undefined){
        if(raw.mode!=='explore'||!['mode,origin,request','mode,network,origin,request','mode,origin,request,storageState','mode,network,origin,request,storageState'].includes(Object.keys(raw).sort().join(',')))throw new JobError('invalid runner mode');
        const network=checkNetwork(raw.network);
        let url;try{url=new URL(raw.origin);}catch{throw new JobError('invalid exploration origin');}
        if(url.protocol!=='http:'||url.hostname!=='app.kody.internal'||url.username||url.password||url.origin!==raw.origin)throw new JobError('invalid exploration origin');
        const request=checkExploreRequest(raw.request);
        const st=raw.storageState;if(st!==undefined&&(!st||typeof st!=='object'||!Array.isArray(st.cookies)||!Array.isArray(st.origins)))throw new JobError('invalid storage state');
        return {mode:'explore',origin:raw.origin,network,request,timeoutMs:request.timeoutMs,...(st?{storageState:st}:{})};
    }
    const job=checkJob(raw);return {mode:'replay',job,timeoutMs:job.timeoutMs};
}

export function runnerDeadlineMs(dispatch){return dispatch.timeoutMs+(dispatch.mode==='explore'||dispatch.mode==='login'?10000:20000);}
