// Run inside a container that reaches OpenBao (scripts/preview/up-profile.sh).
// Exit 0 only when OpenBao answers with the client certificate and refuses the
// same request without it. An unreachable OpenBao is a failure, not a refusal.
const fs = require('node:fs');
const https = require('node:https');

const env = (name) => process.env['API_DEEP_SCAN_OPENBAO_' + name];
const file = (name) => fs.readFileSync(env(name));

const ask = (credentials) =>
    new Promise((resolve) => {
        const req = https.get(
            env('ADDR') + '/v1/sys/seal-status',
            {
                ca: file('CA_FILE'),
                timeout: 10_000,
                agent: false,
                ...credentials,
            },
            (res) => {
                res.resume();
                resolve(String(res.statusCode));
            },
        );
        req.on('timeout', () => req.destroy(new Error('timeout')));
        req.on('error', (e) => resolve(e.code || e.message));
    });

(async () => {
    const known = await ask({
        cert: file('CLIENT_CERT_FILE'),
        key: file('CLIENT_KEY_FILE'),
    });
    const unknown = await ask({});
    console.log(`with a client certificate: ${known}; without: ${unknown}`);
    const refused = /CERTIFICATE_REQUIRED|HANDSHAKE_FAILURE|BAD_CERTIFICATE/;
    process.exitCode = known === '200' && refused.test(unknown) ? 0 : 1;
})();
