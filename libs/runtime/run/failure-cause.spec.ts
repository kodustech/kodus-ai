import { failureCauseLine } from './failure-cause';

const log = (...lines: string[]) => lines.join('\n');

describe('the line that names a failure cause', () => {
    it.each([
        ['npm 10 E404', log('#9 3.1 npm error code E404', '#9 3.1 npm error 404 Not Found - GET http://mirror/npm/left-padx', '#9 3.2 npm error A complete log of this run can be found in: /root/.npm/_logs/x-debug-0.log'), 'npm error 404 Not Found - GET http://mirror/npm/left-padx'],
        ['npm 9 missing script', log('#11 0.9 npm ERR! Missing script: "build"', '#11 0.9 npm ERR! A complete log of this run can be found in: /root/.npm/_logs/x.log'), 'npm ERR! Missing script: "build"'],
        ['a Python import', log('Traceback (most recent call last):', '  File "/app/manage.py", line 3, in <module>', "ModuleNotFoundError: No module named 'django'"), "ModuleNotFoundError: No module named 'django'"],
        // Review of #2981, round 3: a header, an early fatal and pip's notice come before the cause.
        ['a Vite header', log('#8 3.4 error during build:', '#8 3.4 Error: [vite]: Rollup failed to resolve import "lodash-es"'), 'Error: [vite]: Rollup failed to resolve import "lodash-es"'],
        ['an early git fatal', log('fatal: not a git repository (or any of the parent directories): .git', 'Error: [vite]: Rollup failed to resolve import "lodash-es"'), 'Error: [vite]: Rollup failed to resolve import "lodash-es"'],
        ["pip's resolver notice", log("ERROR: pip's dependency resolver does not currently take into account all the packages that are installed.", "ModuleNotFoundError: No module named 'whitenoise'"), "ModuleNotFoundError: No module named 'whitenoise'"],
        // Round 4: tools whose only cause is a bare lowercase error line, and a retry warning before the real error.
        ['yarn v1', log('[2/4] Fetching packages...', 'error An unexpected error occurred: "https://registry.yarnpkg.com/left-padx: Not found".', 'info If you think this is a bug, please open a bug report with the information provided in "/app/yarn-error.log".'), 'error An unexpected error occurred: "https://registry.yarnpkg.com/left-padx: Not found".'],
        ['cargo', log('   Compiling app v0.1.0 (/app)', 'error[E0432]: unresolved import `foo`', 'error: could not compile `app` (bin "app") due to 1 previous error'), 'error[E0432]: unresolved import `foo`'],
        ['a retry before the error', log(' WARN  GET https://registry.npmjs.org/x error (ECONNRESET). Will retry in 10 seconds. 2 retries left.', "Error: Cannot find module 'express'"), "Error: Cannot find module 'express'"],
        ['pip with only its own ERROR line', log('ERROR: Could not find a version that satisfies the requirement djangoo==9.0'), 'ERROR: Could not find a version that satisfies the requirement djangoo==9.0'],
        ['a retry alone, naming the host', log('step failed:', '  WARN  GET https://nodejs.org/download/release/SHASUMS256.txt error (ECONNRESET). Will retry'), 'WARN  GET https://nodejs.org/download/release/SHASUMS256.txt error (ECONNRESET). Will retry'],
    ])('%s', (_label, text, cause) => {
        expect(failureCauseLine(text)).toBe(cause);
    });

    it("never takes Docker's wrapper, and says nothing when no line names a cause", () => {
        expect(failureCauseLine('ERROR: failed to solve: process "/bin/sh -c npm ci" did not complete successfully: exit code: 1')).toBeUndefined();
        expect(failureCauseLine('Progress: resolved 10, reused 0, downloaded 2')).toBeUndefined();
    });
});
