import { sandboxCommandEnv, sandboxEnv } from './local-sandbox.service';

/**
 * The local sandbox runs git and the agent's commands as child processes of
 * the worker. A child inherits what it is given: the worker's own environment
 * holds the database password, the crypto key and the LLM keys, and a command
 * run on a pull request's checkout must never see them. Only what the tools
 * need to work is passed on.
 */
describe('local sandbox environment', () => {
    const saved = { ...process.env };

    beforeEach(() => {
        process.env = {
            PATH: '/usr/local/bin:/usr/bin:/bin',
            HOME: '/home/kodus',
            LANG: 'C.UTF-8',
            TZ: 'UTC',
            API_CRYPTO_KEY: 'worker-crypto-key',
            API_PG_DB_PASSWORD: 'worker-db-password',
            API_OPEN_AI_API_KEY: 'worker-llm-key',
            GIT_DIR: '/repo/.git',
            HTTPS_PROXY: 'http://user:pass@proxy.corp:3128',
            no_proxy: 'localhost',
            GIT_SSL_CAINFO: '/etc/ssl/corp-ca.pem',
            SSL_CERT_FILE: '/etc/ssl/certs/ca.pem',
        };
    });

    afterAll(() => {
        process.env = saved;
    });

    const workerSecrets = [
        'API_CRYPTO_KEY',
        'API_PG_DB_PASSWORD',
        'API_OPEN_AI_API_KEY',
    ];

    describe('for git and the product shell (sandboxEnv)', () => {
        it('carries none of the worker secrets', () => {
            const env = sandboxEnv();
            for (const key of workerSecrets) {
                expect(env).not.toHaveProperty(key);
            }
        });

        it('keeps what git needs to run and reach the git server', () => {
            expect(sandboxEnv()).toEqual({
                PATH: '/usr/local/bin:/usr/bin:/bin',
                HOME: '/home/kodus',
                LANG: 'C.UTF-8',
                TZ: 'UTC',
                HTTPS_PROXY: 'http://user:pass@proxy.corp:3128',
                no_proxy: 'localhost',
                GIT_SSL_CAINFO: '/etc/ssl/corp-ca.pem',
                SSL_CERT_FILE: '/etc/ssl/certs/ca.pem',
            });
        });

        it('drops the variables that relocate git', () => {
            expect(sandboxEnv()).not.toHaveProperty('GIT_DIR');
        });

        it('adds the call-scoped variables, which win over the inherited ones', () => {
            const env = sandboxEnv({ GIT_CONFIG_COUNT: '1', HOME: '/tmp/h' });
            expect(env.GIT_CONFIG_COUNT).toBe('1');
            expect(env.HOME).toBe('/tmp/h');
        });

        it('never lets a call-scoped variable relocate git', () => {
            expect(sandboxEnv({ GIT_DIR: '/elsewhere' })).not.toHaveProperty(
                'GIT_DIR',
            );
        });
    });

    describe("for the agent's commands (sandboxCommandEnv)", () => {
        it('carries none of the worker secrets, nor the proxy and its password', () => {
            const env = sandboxCommandEnv();
            for (const key of [...workerSecrets, 'HTTPS_PROXY', 'no_proxy']) {
                expect(env).not.toHaveProperty(key);
            }
        });

        it('keeps only what a reader needs to run', () => {
            expect(sandboxCommandEnv()).toEqual({
                PATH: '/usr/local/bin:/usr/bin:/bin',
                HOME: '/home/kodus',
                LANG: 'C.UTF-8',
                TZ: 'UTC',
            });
        });

        it('adds the call-scoped variables', () => {
            expect(sandboxCommandEnv({ FOO: 'bar' }).FOO).toBe('bar');
        });
    });
});
