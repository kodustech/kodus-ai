import { DEV_SECRET_SEAL_KEY_HEX } from '../testing/dev-seal-key';
import { AUTO_EXECUTOR_ID, loadRuntimeConfig, loadSetupConfig, loadWorkerConfig, PG_POOL_HEADROOM, workflowSlotsPerReplica } from './config';
import { DEFAULT_EXERCISED_LINES_THRESHOLD_PERCENT } from '@libs/runtime/contracts/limits';
import { signUploadGrant } from '@libs/runtime/contracts/evidence';
import { UploadGrantSchema } from '@libs/runtime/protocol/messages';

describe('runtime config', () => {
    it('enables short Cypress batches only when explicitly requested', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        expect(loadWorkerConfig(base).suiteShortCypressBatches).toBe(false);
        expect(loadWorkerConfig({ ...base, RUNTIME_SUITE_SHORT_CYPRESS_BATCHES: '0' }).suiteShortCypressBatches).toBe(false);
        expect(loadWorkerConfig({ ...base, RUNTIME_SUITE_SHORT_CYPRESS_BATCHES: '1' }).suiteShortCypressBatches).toBe(true);
        expect(() => loadWorkerConfig({ ...base, RUNTIME_SUITE_SHORT_CYPRESS_BATCHES: '2' })).toThrow('RUNTIME_SUITE_SHORT_CYPRESS_BATCHES must be 0 or 1');
    });

    it.each([
        'http://host.orb.internal:3420/',
        'http://169.254.169.254/',
        'file:///PRIVATE_SENTINEL',
        'https://user:PRIVATE_SENTINEL@evidence.example.test/',
        'http://localhost:3420/base?token=PRIVATE_SENTINEL',
        'https://evidence.example.test/#PRIVATE_SENTINEL',
    ])(
        'refuses an upload base that cannot produce a valid cell grant without reflecting its value',
        (uploadUrl) => {
            const env = {
                RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX,
                RUNTIME_EVIDENCE_UPLOAD_URL: uploadUrl,
            };
            expect(() => loadWorkerConfig(env)).toThrow(
                /RUNTIME_EVIDENCE_UPLOAD_URL/,
            );
            try {
                loadWorkerConfig(env);
            } catch (e) {
                expect((e as Error).message).not.toContain(uploadUrl);
                expect((e as Error).message).not.toContain('PRIVATE_SENTINEL');
            }
        },
    );

    it.each([
        'https://evidence.example.test/storage/',
        'http://localhost:3420/',
        'http://127.0.0.1:3420/',
        'http://runtime-evidence:3420/',
    ])('accepts existing grant policy for %s', (uploadUrl) => {
        const config = loadWorkerConfig({
            RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX,
            RUNTIME_EVIDENCE_UPLOAD_URL: uploadUrl,
        });
        expect(config.evidence.uploadUrl).toBe(uploadUrl);
        const grant = signUploadGrant({
            baseUrl: config.evidence.uploadUrl!,
            organizationId: 'config-check',
            runId: 'config-check',
            side: 'base',
            stepId: '00000000-0000-4000-8000-000000000000',
            type: 'logs',
            secret: '0'.repeat(32),
            nonce: 'configuration-check',
            ttlSeconds: 60,
        });
        expect(UploadGrantSchema.safeParse(grant).success).toBe(true);
    });

    it('keeps uploads absent when no upload base was configured', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        expect(loadWorkerConfig(base).evidence.uploadUrl).toBeUndefined();
        expect(
            loadWorkerConfig({ ...base, RUNTIME_EVIDENCE_UPLOAD_URL: '' })
                .evidence.uploadUrl,
        ).toBeUndefined();
    });

    it('keeps round snapshots on unless RUNTIME_ROUND_SNAPSHOTS is 0, and refuses any other value', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        expect(loadWorkerConfig(base).roundSnapshots).toBe(true);
        expect(loadWorkerConfig({ ...base, RUNTIME_ROUND_SNAPSHOTS: '0' }).roundSnapshots).toBe(false);
        expect(loadWorkerConfig({ ...base, RUNTIME_ROUND_SNAPSHOTS: '1' }).roundSnapshots).toBe(true);
        expect(() => loadWorkerConfig({ ...base, RUNTIME_ROUND_SNAPSHOTS: 'true' })).toThrow(/RUNTIME_ROUND_SNAPSHOTS must be 0 or 1/);
    });

    it('keeps durable admission opt-in and bounds pending input by counts and bytes', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        expect((loadWorkerConfig(base) as any).durableAdmission).toBe(false);
        const config = loadWorkerConfig({
            ...base,
            RUNTIME_DURABLE_ADMISSION: '1',
            RUNTIME_GLOBAL_CONCURRENCY: '3',
            RUNTIME_ORG_CONCURRENCY: '2',
        }) as any;
        expect(config.durableAdmission).toBe(true);
        expect(config.admission).toMatchObject({
            globalWaiting: 1000,
            perOrgWaiting: 100,
            globalExecuting: 3,
            perOrgExecuting: 2,
            maxPayloadBytes: 20 * 1024 * 1024,
            globalBacklogBytes: 256 * 1024 * 1024,
            orgBacklogBytes: 64 * 1024 * 1024,
        });
        expect(() =>
            loadWorkerConfig({ ...base, RUNTIME_DURABLE_ADMISSION: 'maybe' }),
        ).toThrow(/RUNTIME_DURABLE_ADMISSION/);
        expect(() =>
            loadWorkerConfig({ ...base, RUNTIME_ADMISSION_RETRY_MS: '0' }),
        ).toThrow(/RUNTIME_ADMISSION_RETRY_MS/);
        expect(() =>
            loadWorkerConfig({
                ...base,
                RUNTIME_DURABLE_ADMISSION: '1',
                RUNTIME_SWEEPER: 'false',
            }),
        ).toThrow(/RUNTIME_SWEEPER/);
        expect(
            loadWorkerConfig({ ...base, RUNTIME_GLOBAL_CONCURRENCY: '1' })
                .admission.perOrgExecuting,
        ).toBe(1);
    });
    it('runs 16 setups across the app and 10 workflows per replica unless set, never above the global limit', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        const c = loadWorkerConfig(base);
        expect([c.setupConcurrency, c.workerConcurrency, c.admission.globalSetups]).toEqual([16, 10, 16]);
        const small = loadWorkerConfig({ ...base, RUNTIME_GLOBAL_CONCURRENCY: '3' });
        expect([small.setupConcurrency, small.workerConcurrency]).toEqual([3, 3]);
        expect(loadWorkerConfig({ ...base, RUNTIME_SETUP_CONCURRENCY: '1', RUNTIME_WORKER_CONCURRENCY: '20' }).workerConcurrency).toBe(20);
        for (const [name, bad] of [['RUNTIME_SETUP_CONCURRENCY', '0'], ['RUNTIME_WORKER_CONCURRENCY', '129'], ['RUNTIME_WORKER_CONCURRENCY', '0']])
            expect(() => loadWorkerConfig({ ...base, [name]: bad })).toThrow(new RegExp(name));
    });
    it('sizes the store pool from the workflows one replica runs at once, plus headroom', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        // 10 Runs + 10 setups + 10 suites on one replica (each queue at the replica's 10).
        const c = loadWorkerConfig(base);
        expect(workflowSlotsPerReplica(c)).toBe(30);
        expect(c.pg.poolMax).toBe(30 + PG_POOL_HEADROOM);
        // A replica limited to 5: 5 Runs + 5 setups + 5 suites.
        const capped = loadWorkerConfig({ ...base, RUNTIME_WORKER_CONCURRENCY: '5' });
        expect(workflowSlotsPerReplica(capped)).toBe(15);
        expect(capped.pg.poolMax).toBe(15 + PG_POOL_HEADROOM);
        // Durable admission: Runs and setups share the execution queue; the admission and finalize attempts run beside them.
        const durable = loadWorkerConfig({ ...base, RUNTIME_DURABLE_ADMISSION: '1' });
        expect(workflowSlotsPerReplica(durable)).toBe(10 + 10 + 2 * 8);
        expect(durable.pg.poolMax).toBe(36 + PG_POOL_HEADROOM);
        // An explicit size at or above the need wins.
        expect(loadWorkerConfig({ ...base, RUNTIME_PG_POOL_MAX: '150' }).pg.poolMax).toBe(150);
        expect(loadWorkerConfig({ ...base, RUNTIME_PG_POOL_MAX: String(30 + PG_POOL_HEADROOM) }).pg.poolMax).toBe(30 + PG_POOL_HEADROOM);
    });
    it('refuses to boot with a store pool smaller than the workflows it serves, naming the knobs', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        expect(() => loadWorkerConfig({ ...base, RUNTIME_PG_POOL_MAX: '10' })).toThrow(
            new RegExp(`RUNTIME_PG_POOL_MAX \\(10\\) is below the ${30 + PG_POOL_HEADROOM} connections .*RUNTIME_WORKER_CONCURRENCY`),
        );
        expect(() => loadWorkerConfig({ ...base, RUNTIME_PG_POOL_MAX: String(30 + PG_POOL_HEADROOM - 1) })).toThrow(/RUNTIME_PG_POOL_MAX/);
        // Lowering the concurrency makes the same pool fit: 2 Runs + 2 setups + 1 suite.
        expect(loadWorkerConfig({ ...base, RUNTIME_PG_POOL_MAX: String(5 + PG_POOL_HEADROOM), RUNTIME_WORKER_CONCURRENCY: '2', RUNTIME_SUITE_CONCURRENCY: '1' }).pg.poolMax).toBe(5 + PG_POOL_HEADROOM);
    });
    it('keeps a Run green only when half its measured changed lines ran, unless RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT says another share from 0 to 100', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        expect(loadWorkerConfig(base).exercisedLinesThresholdPercent).toBe(DEFAULT_EXERCISED_LINES_THRESHOLD_PERCENT);
        expect(loadWorkerConfig({ ...base, RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT: '0' }).exercisedLinesThresholdPercent).toBe(0);
        expect(loadWorkerConfig({ ...base, RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT: '100' }).exercisedLinesThresholdPercent).toBe(100);
        for (const bad of ['-1', '101', '50.5', 'half'])
            expect(() => loadWorkerConfig({ ...base, RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT: bad })).toThrow(/RUNTIME_EXERCISED_LINES_THRESHOLD_PERCENT/);
    });
    it('lets a Run wait 30 min for room on a host unless RUNTIME_CAPACITY_WAIT_MAX_MS says less, down to not waiting at all', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        expect(loadWorkerConfig(base).capacityWaitMaxMs).toBe(30 * 60_000);
        expect(loadWorkerConfig({ ...base, RUNTIME_CAPACITY_WAIT_MAX_MS: '0' }).capacityWaitMaxMs).toBe(0);
        expect(loadWorkerConfig({ ...base, RUNTIME_CAPACITY_WAIT_MAX_MS: '300000' }).capacityWaitMaxMs).toBe(300_000);
        for (const bad of ['-1', '1800001', '1.5', 'soon'])
            expect(() => loadWorkerConfig({ ...base, RUNTIME_CAPACITY_WAIT_MAX_MS: bad })).toThrow(/RUNTIME_CAPACITY_WAIT_MAX_MS/);
    });
    // A 50-org burst at the default 20 Runs at once is three waves; a Run holds its slot up to 45 min (plus up to 30 min for
    // room on a host), so the last wave starts within ~90 min. 30 min timed out the tail of every burst as "no capacity".
    it('times a Run out after 2 h in the queue unless RUNTIME_QUEUE_TIMEOUT_MS says otherwise, between 5 min and 4 h (P16)', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        expect(loadWorkerConfig(base).queueTimeoutMs).toBe(2 * 60 * 60_000);
        expect(loadWorkerConfig({ ...base, RUNTIME_QUEUE_TIMEOUT_MS: '1800000' }).queueTimeoutMs).toBe(30 * 60_000);
        expect(loadWorkerConfig({ ...base, RUNTIME_QUEUE_TIMEOUT_MS: '7200000' }).queueTimeoutMs).toBe(2 * 60 * 60_000);
        for (const bad of ['299999', '14400001', '1.5', 'later'])
            expect(() => loadWorkerConfig({ ...base, RUNTIME_QUEUE_TIMEOUT_MS: bad })).toThrow(/RUNTIME_QUEUE_TIMEOUT_MS/);
        // Durable admission waits as long as the queue does.
        expect(loadWorkerConfig({ ...base, RUNTIME_QUEUE_TIMEOUT_MS: '7200000' }).admission.waitMs).toBe(2 * 60 * 60_000);
    });
    it('gives durable admission enough attempts to last the queue budget unless RUNTIME_ADMISSION_MAX_ATTEMPTS says otherwise', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        // 2 h of 5 s retries: 360 attempts (the old default) ran out at 30 min, before the deadline.
        expect(loadWorkerConfig(base).admission.maxAttempts).toBe(1440);
        expect(loadWorkerConfig({ ...base, RUNTIME_QUEUE_TIMEOUT_MS: '1800000' }).admission.maxAttempts).toBe(360);
        expect(loadWorkerConfig({ ...base, RUNTIME_ADMISSION_MAX_ATTEMPTS: '50' }).admission.maxAttempts).toBe(50);
    });
    it('asks every Run and setup claim at least kernel isolation in the production image, any elsewhere, unless RUNTIME_ISOLATION_MINIMUM says otherwise (F4)', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        expect(loadWorkerConfig(base).isolationMinimum).toBe('any');
        expect(loadWorkerConfig({ ...base, RUNTIME_ISOLATION_MINIMUM: 'vm' }).isolationMinimum).toBe('vm');
        expect(() => loadWorkerConfig({ ...base, RUNTIME_ISOLATION_MINIMUM: 'none' })).toThrow();
    });
    it('routes the repositories in RUNTIME_MICROVM_REPOS to microVM cells: none by default, lowercased and deduplicated, a malformed name refused', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        expect(loadWorkerConfig(base).microvmRepos).toEqual([]);
        expect(loadWorkerConfig({ ...base, RUNTIME_MICROVM_REPOS: ' Acme/Shop, acme/shop ,grp/sub/app' }).microvmRepos).toEqual(['acme/shop', 'grp/sub/app']);
        for (const bad of ['shop', 'acme/', 'acme/shop;x', '/shop']) expect(() => loadWorkerConfig({ ...base, RUNTIME_MICROVM_REPOS: bad })).toThrow(/RUNTIME_MICROVM_REPOS/);
    });
    it('deletes terminal DBOS workflows past 30 days unless RUNTIME_DBOS_RETENTION_DAYS says otherwise, never under 8 (a fork gate waits 7)', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        expect(loadWorkerConfig(base).dbosRetentionDays).toBe(30);
        expect(loadWorkerConfig({ ...base, RUNTIME_DBOS_RETENTION_DAYS: '90' }).dbosRetentionDays).toBe(90);
        for (const bad of ['7', '0', '1.5', 'month']) expect(() => loadWorkerConfig({ ...base, RUNTIME_DBOS_RETENTION_DAYS: bad })).toThrow(/RUNTIME_DBOS_RETENTION_DAYS/);
    });

    it('deletes an ended Run past 365 days unless RUNTIME_RUN_RETENTION_DAYS says otherwise, never under 30 or over 3650', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        expect(loadWorkerConfig(base).runRetentionDays).toBe(365);
        expect(loadWorkerConfig({ ...base, RUNTIME_RUN_RETENTION_DAYS: '90' }).runRetentionDays).toBe(90);
        expect(loadWorkerConfig({ ...base, RUNTIME_RUN_RETENTION_DAYS: '30' }).runRetentionDays).toBe(30);
        expect(loadWorkerConfig({ ...base, RUNTIME_RUN_RETENTION_DAYS: '3650' }).runRetentionDays).toBe(3650);
        for (const bad of ['29', '0', '3651', '1.5', 'year']) expect(() => loadWorkerConfig({ ...base, RUNTIME_RUN_RETENTION_DAYS: bad })).toThrow(/RUNTIME_RUN_RETENTION_DAYS/);
    });
    it("holds one organization's setups to what the app runs at once unless set, between 1 and 64", () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        expect(loadWorkerConfig(base)).toMatchObject({ setupPerOrg: 16, setupConcurrency: 16 });
        expect(loadWorkerConfig({ ...base, RUNTIME_SETUP_PER_ORG: '32' }).setupPerOrg).toBe(32);
        for (const bad of ['0', '65', '1.5'])
            expect(() => loadWorkerConfig({ ...base, RUNTIME_SETUP_PER_ORG: bad })).toThrow(/RUNTIME_SETUP_PER_ORG/);
    });

    it('holds one organization to what the app runs at once, Runs and suites alike, and a suite to the 24 hosts its recipe may ask, unless set', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        expect(loadWorkerConfig(base)).toMatchObject({ suitePerOrg: 16, suiteConcurrency: 16, suiteMaxHosts: 24, partitionConcurrency: 128, globalConcurrency: 128 });
        expect(loadWorkerConfig({ ...base, RUNTIME_SUITE_PER_ORG: '2', RUNTIME_SUITE_CONCURRENCY: '4', RUNTIME_SUITE_MAX_HOSTS: '64' })).toMatchObject({ suitePerOrg: 2, suiteConcurrency: 4, suiteMaxHosts: 64 });
        for (const [name, bad] of [['RUNTIME_SUITE_PER_ORG', '65'], ['RUNTIME_SUITE_CONCURRENCY', '0'], ['RUNTIME_SUITE_MAX_HOSTS', '65']]) expect(() => loadWorkerConfig({ ...base, [name]: bad })).toThrow(new RegExp(name));
    });

    it('requires an explicit worker release in production and uses development only outside production', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        expect(loadWorkerConfig(base).releaseVersion).toBe('development');
        expect(
            loadWorkerConfig({
                ...base,
                RUNTIME_RELEASE_VERSION: 'x'.repeat(128),
            }).releaseVersion,
        ).toHaveLength(128);
        for (const production of [
            { NODE_ENV: 'production' },
            { RUNTIME_PRODUCTION_IMAGE: '1' },
        ]) {
            expect(() => loadWorkerConfig({ ...base, ...production })).toThrow(
                /RUNTIME_RELEASE_VERSION/,
            );
            expect(
                loadWorkerConfig({
                    ...base,
                    ...production,
                    // The production image refuses the dev key (test below).
                    RUNTIME_SECRET_SEAL_KEY: 'a1'.repeat(32),
                    RUNTIME_RELEASE_VERSION: 'runtime-e968eceb5',
                    RUNTIME_EXECUTOR_ID: 'runtime-worker-0',
                }).releaseVersion,
            ).toBe('runtime-e968eceb5');
        }
    });

    it('validates release identities without reflecting invalid input', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        for (const value of [
            '',
            ' ',
            'release/SECRET',
            'release\nSECRET',
            'release\n',
            'x'.repeat(129),
        ]) {
            expect(() =>
                loadWorkerConfig({ ...base, RUNTIME_RELEASE_VERSION: value }),
            ).toThrow(/RUNTIME_RELEASE_VERSION/);
            try {
                loadWorkerConfig({ ...base, RUNTIME_RELEASE_VERSION: value });
            } catch (e) {
                expect((e as Error).message).not.toContain('SECRET');
            }
        }
    });

    // DBOS recovers PENDING workflows by executor id, and every replica without one is 'local'.
    it('a production worker refuses to start without its own DBOS executor id', () => {
        const prod = { NODE_ENV: 'production', RUNTIME_RELEASE_VERSION: 'r1', RUNTIME_SECRET_SEAL_KEY: 'a1'.repeat(32) };
        expect(() => loadWorkerConfig(prod)).toThrow(/RUNTIME_EXECUTOR_ID \(or DBOS__VMID\) is required in production/);
        expect(() => loadWorkerConfig({ ...prod, DBOS__VMID: 'local' })).toThrow(/not 'local'/);
        expect(() => loadWorkerConfig({ ...prod, RUNTIME_EXECUTOR_ID: 'a', DBOS__VMID: 'b' })).toThrow(/disagree/);
        expect(() => loadWorkerConfig({ ...prod, RUNTIME_EXECUTOR_ID: 'worker/0' })).toThrow(/RUNTIME_EXECUTOR_ID must be/);
        expect(loadWorkerConfig({ ...prod, RUNTIME_EXECUTOR_ID: 'runtime-worker-0' }).executorId).toBe('runtime-worker-0');
        expect(loadWorkerConfig({ ...prod, DBOS__VMID: 'runtime-worker-1' }).executorId).toBe('runtime-worker-1');
        expect(loadWorkerConfig({ RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX }).executorId).toBeUndefined();
    });

    // One id per ECS task (worker/drain/executor-identity.ts resolves it and the slot at boot); a fixed id keeps working as before.
    it('RUNTIME_EXECUTOR_ID=@auto needs the ECS task metadata URI, and nothing else of ours', () => {
        const prod = { NODE_ENV: 'production', RUNTIME_RELEASE_VERSION: 'r1', RUNTIME_SECRET_SEAL_KEY: 'a1'.repeat(32), RUNTIME_EXECUTOR_ID: '@auto' };
        const meta = { ECS_CONTAINER_METADATA_URI_V4: 'http://169.254.170.2/v4/abc' };
        expect(() => loadWorkerConfig(prod)).toThrow(/requires ECS_CONTAINER_METADATA_URI_V4/);
        expect(() => loadWorkerConfig({ ...prod, ECS_CONTAINER_METADATA_URI_V4: 'not a url' })).toThrow(/requires ECS_CONTAINER_METADATA_URI_V4/);
        expect(() => loadWorkerConfig({ ...prod, ...meta, DBOS__VMID: 'x' })).toThrow(/unset DBOS__VMID/);
        const c = loadWorkerConfig({ ...prod, ...meta });
        expect(c.executorId).toBeUndefined();
        expect(c.executorAuto).toEqual({ metadataUri: meta.ECS_CONTAINER_METADATA_URI_V4 });
        expect(loadWorkerConfig({ ...prod, RUNTIME_EXECUTOR_ID: 'runtime-worker-0', ...meta }).executorAuto).toBeUndefined();
    });

    // An image-only rollback keeps the task definition's env. Releases before auto ids (origin/main's executorIdOf) took any
    // id of their alphabet, so a plain word like 'auto' would boot every task of the rollback under that one shared id. The
    // sentinel is outside that alphabet: an older release refuses to boot on it instead.
    it('the auto sentinel is one a release before auto ids refuses at boot, and the bare word auto stays a fixed id as there', () => {
        const mainAccepts = (id: string) => !(id === 'local' || id.length > 128 || !/^[A-Za-z0-9]/.test(id) || /[^A-Za-z0-9._-]/.test(id));
        expect(AUTO_EXECUTOR_ID).toBe('@auto');
        expect(mainAccepts(AUTO_EXECUTOR_ID)).toBe(false);
        expect(mainAccepts('auto')).toBe(true);
        const prod = { NODE_ENV: 'production', RUNTIME_RELEASE_VERSION: 'r1', RUNTIME_SECRET_SEAL_KEY: 'a1'.repeat(32), ECS_CONTAINER_METADATA_URI_V4: 'http://169.254.170.2/v4/abc' };
        const bare = loadWorkerConfig({ ...prod, RUNTIME_EXECUTOR_ID: 'auto' });
        expect(bare.executorId).toBe('auto');
        expect(bare.executorAuto).toBeUndefined();
        // Nothing else new is accepted: other values outside the alphabet still fail as there.
        for (const id of ['@Auto', '@auto ', '@ecs', ':auto']) expect(() => loadWorkerConfig({ ...prod, RUNTIME_EXECUTOR_ID: id })).toThrow(/RUNTIME_EXECUTOR_ID must be/);
    });

    it('ECS task protection is on only with RUNTIME_EXECUTOR_ID=@auto inside an ECS task (ECS_AGENT_URI)', () => {
        const prod = { NODE_ENV: 'production', RUNTIME_RELEASE_VERSION: 'r1', RUNTIME_SECRET_SEAL_KEY: 'a1'.repeat(32) };
        const auto = { ...prod, RUNTIME_EXECUTOR_ID: '@auto', ECS_CONTAINER_METADATA_URI_V4: 'http://169.254.170.2/v4/abc' };
        const agent = { ECS_AGENT_URI: 'http://169.254.170.2/api/x' };
        expect(loadWorkerConfig({ ...auto, ...agent }).ecsTaskProtection).toEqual({ agentUri: agent.ECS_AGENT_URI });
        expect(loadWorkerConfig(auto).ecsTaskProtection).toBeUndefined();
        expect(loadWorkerConfig({ ...prod, RUNTIME_EXECUTOR_ID: 'runtime-worker-0', ...agent }).ecsTaskProtection).toBeUndefined();
        expect(loadWorkerConfig({ RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX, ...agent }).ecsTaskProtection).toBeUndefined();
        expect(() => loadWorkerConfig({ ...auto, ECS_AGENT_URI: 'agent' })).toThrow(/ECS_AGENT_URI must be an http\(s\) URL/);
    });

    it('RUNTIME_HUB_PROXY_PROTOCOL_FROM is off by default and takes only addresses or CIDRs', () => {
        expect(loadRuntimeConfig({}).proxyProtocolFrom).toEqual([]);
        expect(loadRuntimeConfig({ RUNTIME_HUB_PROXY_PROTOCOL_FROM: ' 10.0.0.0/8, 2001:db8::1 ' }).proxyProtocolFrom).toEqual(['10.0.0.0/8', '2001:db8::1']);
        for (const bad of ['lb.internal', '10.0.0.0/33', '10.0.0.1/8/2']) expect(() => loadRuntimeConfig({ RUNTIME_HUB_PROXY_PROTOCOL_FROM: bad })).toThrow('RUNTIME_HUB_PROXY_PROTOCOL_FROM');
    });

    it('gives an org no daily limit of machine minutes unless RUNTIME_MACHINE_MINUTES_PER_ORG_DAY sets one', () => {
        expect(loadRuntimeConfig({}).machineMinutesPerOrgDay).toBe(0);
        expect(loadRuntimeConfig({ RUNTIME_MACHINE_MINUTES_PER_ORG_DAY: '0' }).machineMinutesPerOrgDay).toBe(0);
        expect(loadRuntimeConfig({ RUNTIME_MACHINE_MINUTES_PER_ORG_DAY: '600' }).machineMinutesPerOrgDay).toBe(600);
        expect(() => loadRuntimeConfig({ RUNTIME_MACHINE_MINUTES_PER_ORG_DAY: '-1' })).toThrow(/RUNTIME_MACHINE_MINUTES_PER_ORG_DAY/);
    });

    it("admits a sandbox that asks no size at 2048 MB on a cell that names none, unless RUNTIME_SANDBOX_MEMORY_MB says otherwise", () => {
        expect(loadRuntimeConfig({}).sandboxMemoryMb).toBe(2_048);
        expect(loadRuntimeConfig({ RUNTIME_SANDBOX_MEMORY_MB: '4096' }).sandboxMemoryMb).toBe(4_096);
        expect(() => loadRuntimeConfig({ RUNTIME_SANDBOX_MEMORY_MB: '100' })).toThrow(/RUNTIME_SANDBOX_MEMORY_MB/);
    });

    it('separates the internal listener from the public one', () => {
        const c = loadRuntimeConfig({ RUNTIME_HUB_PORT: '3410' });
        expect(c.internalPort).toBe(3411);
        expect(() =>
            loadRuntimeConfig({
                RUNTIME_HUB_PORT: '3410',
                RUNTIME_HUB_INTERNAL_PORT: '3410',
            }),
        ).toThrow(/must differ/);
    });

    it('refuses the test-only and insecure switches in the production image', () => {
        const plaintext = {
            RUNTIME_TEST_ONLY_PLAINTEXT: '1',
            RUNTIME_INTERNAL_TOKEN: 'a-long-enough-token',
        };
        expect(() => loadRuntimeConfig(plaintext)).not.toThrow();
        expect(() =>
            loadRuntimeConfig({ ...plaintext, NODE_ENV: 'production' }),
        ).toThrow(/RUNTIME_TEST_ONLY_PLAINTEXT/);
        expect(() =>
            loadRuntimeConfig({
                RUNTIME_PRODUCTION_IMAGE: '1',
                RUNTIME_DEV_ALLOW_INSECURE_CELLS: '1',
            }),
        ).toThrow(/RUNTIME_DEV_ALLOW_INSECURE_CELLS/);
        expect(() =>
            loadRuntimeConfig({
                RUNTIME_PRODUCTION_IMAGE: '1',
                RUNTIME_ENV_DRIVER: 'fake',
            }),
        ).toThrow(/RUNTIME_ENV_DRIVER=fake/);
    });

    it('has no default shared tokens: plaintext mode needs an explicit, long internal token', () => {
        expect(() =>
            loadRuntimeConfig({ RUNTIME_TEST_ONLY_PLAINTEXT: '1' }),
        ).toThrow(/RUNTIME_INTERNAL_TOKEN is required/);
        expect(() =>
            loadRuntimeConfig({
                RUNTIME_TEST_ONLY_PLAINTEXT: '1',
                RUNTIME_INTERNAL_TOKEN: 'short',
            }),
        ).toThrow(/16 characters/);
        expect(
            loadRuntimeConfig({
                RUNTIME_TEST_ONLY_PLAINTEXT: '1',
                RUNTIME_INTERNAL_TOKEN: 'a-long-enough-token',
            }).testOnlyPlaintext!.cellTokens,
        ).toEqual({});
    });

    it('writes the Run stream to Postgres unless told file', () => {
        expect(loadRuntimeConfig({}).streamStore).toBe('postgres');
        expect(
            loadRuntimeConfig({ RUNTIME_STREAM_STORE: 'file' }).streamStore,
        ).toBe('file');
        expect(() =>
            loadRuntimeConfig({ RUNTIME_STREAM_STORE: 'disk' }),
        ).toThrow();
    });

    it('the worker keeps evidence on the volume unless told s3, and s3 needs its bucket and keys', () => {
        const base = { RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX };
        expect(loadWorkerConfig(base).evidence).toMatchObject({
            store: 'file',
        });
        expect(() =>
            loadWorkerConfig({ ...base, RUNTIME_EVIDENCE_STORE: 's3' }),
        ).toThrow(/RUNTIME_EVIDENCE_S3_BUCKET/);
        const c = loadWorkerConfig({
            ...base,
            RUNTIME_EVIDENCE_STORE: 's3',
            RUNTIME_EVIDENCE_S3_BUCKET: 'kodus-evidence',
            RUNTIME_EVIDENCE_S3_ACCESS_KEY_ID: 'AKIDWORKER',
            RUNTIME_EVIDENCE_S3_SECRET_ACCESS_KEY: 'worker-secret-value-000000',
        });
        expect(c.evidence.s3).toMatchObject({
            bucket: 'kodus-evidence',
            credentials: { accessKeyId: 'AKIDWORKER' },
        });
        expect(JSON.stringify(c)).not.toContain('worker-secret-value-000000');
    });

    it('fails fast on a malformed number or JSON value', () => {
        expect(() =>
            loadRuntimeConfig({ RUNTIME_ORG_CONCURRENCY: 'two' }),
        ).toThrow(/RUNTIME_ORG_CONCURRENCY/);
        expect(() =>
            loadRuntimeConfig({ RUNTIME_MANAGED_CELLS: '{oops' }),
        ).toThrow(/RUNTIME_MANAGED_CELLS must be JSON/);
    });

    it('a production worker refuses the dev-only evidence signing secret, or one shorter than 32 characters', () => {
        const prod = { NODE_ENV: 'production', RUNTIME_RELEASE_VERSION: 'r1', RUNTIME_SECRET_SEAL_KEY: 'a1'.repeat(32), RUNTIME_EXECUTOR_ID: 'runtime-worker-0' };
        expect(() => loadWorkerConfig({ ...prod, RUNTIME_EVIDENCE_SIGNING_SECRET: 'dev-only-runtime-evidence-signing-secret-000000' })).toThrow(/RUNTIME_EVIDENCE_SIGNING_SECRET is the dev-only value/);
        expect(() => loadWorkerConfig({ ...prod, RUNTIME_EVIDENCE_SIGNING_SECRET: 'short' })).toThrow(/RUNTIME_EVIDENCE_SIGNING_SECRET must be at least 32 characters/);
        expect(loadWorkerConfig({ ...prod, RUNTIME_EVIDENCE_SIGNING_SECRET: 'e'.repeat(40) }).evidence.secret).toBe('e'.repeat(40));
        expect(loadWorkerConfig({ RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX, RUNTIME_EVIDENCE_SIGNING_SECRET: 'short' }).evidence.secret).toBe('short');
    });

    it('a production worker refuses the dev-only seal key that is public in the repo', () => {
        const prod = { NODE_ENV: 'production', RUNTIME_RELEASE_VERSION: 'r1' };
        expect(() =>
            loadWorkerConfig({ ...prod, RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX }),
        ).toThrow(/dev-only seal key/);
        const ownKey = 'a1'.repeat(32);
        let error: unknown;
        try {
            loadWorkerConfig({ ...prod, RUNTIME_SECRET_SEAL_KEY: ownKey });
        } catch (e) {
            error = e;
        }
        expect(String(error ?? '')).not.toMatch(/seal key/i);
    });

    it('the worker does not start without a 32-byte seal key', () => {
        expect(() => loadWorkerConfig({})).toThrow(
            /RUNTIME_SECRET_SEAL_KEY is required/,
        );
        expect(() =>
            loadWorkerConfig({ RUNTIME_SECRET_SEAL_KEY: 'abcd' }),
        ).toThrow(/RUNTIME_SECRET_SEAL_KEY/);
        const w = loadWorkerConfig({
            RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX,
            RUNTIME_GIT_PROVIDER: 'gitlab',
        });
        expect(w.secretSealKey).toHaveLength(32);
        expect(w.git.provider).toBe('gitlab');
        expect(() =>
            loadWorkerConfig({
                RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX,
                RUNTIME_GIT_PROVIDER: 'svn',
            }),
        ).toThrow();
    });

    it("caps an org's live claims on shared cells only when set, never at 0", () => {
        expect(
            loadWorkerConfig({
                RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX,
            }).orgSharedClaimCap,
        ).toBe(1_000_000);
        expect(
            loadWorkerConfig({
                RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX,
                RUNTIME_ORG_SHARED_CLAIM_CAP: '3',
            }).orgSharedClaimCap,
        ).toBe(3);
        expect(() =>
            loadWorkerConfig({
                RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX,
                RUNTIME_ORG_SHARED_CLAIM_CAP: '0',
            }),
        ).toThrow(/RUNTIME_ORG_SHARED_CLAIM_CAP/);
    });
});

describe('RUNTIME_SETUP_AUTHOR_REPAIRS', () => {
    const repairs = (value?: string) => loadSetupConfig(value === undefined ? {} : { RUNTIME_SETUP_AUTHOR_REPAIRS: value }).authorRepairs;

    it('repairs a failed recipe of Kody three times in one setup when unset or empty', () => {
        expect(repairs()).toBe(3);
        expect(repairs('')).toBe(3);
    });

    it('reads a whitespace-only value as unset, not as 0 (repairs stay on)', () => {
        expect(repairs('  ')).toBe(3);
        expect(repairs('\t\n')).toBe(3);
    });

    it('reads a padded number as that number', () => {
        expect(repairs(' 1 ')).toBe(1);
    });

    it('turns repairs off with 0', () => {
        expect(repairs('0')).toBe(0);
    });

    it('takes any whole number up to 5', () => {
        expect(repairs('1')).toBe(1);
        expect(repairs('5')).toBe(5);
    });

    it.each(['6', '-1', '1.5', 'two', 'true'])('refuses %j, so the worker does not start', (value) => {
        expect(() => repairs(value)).toThrow('RUNTIME_SETUP_AUTHOR_REPAIRS');
    });

    it('is what the worker config carries to the setup service', () => {
        expect(loadWorkerConfig({ RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX, RUNTIME_SETUP_AUTHOR_REPAIRS: '0' }).setup.authorRepairs).toBe(0);
        expect(loadWorkerConfig({ RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX }).setup.authorRepairs).toBe(3);
    });
});

describe('tokens per Run', () => {
    it('sets no limit on the worker side unless an operator does', () => {
        expect(loadWorkerConfig({ RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX }).maxTokensPerRun).toBeUndefined();
        expect(loadWorkerConfig({ RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX, RUNTIME_MAX_TOKENS_PER_RUN: '  ' }).maxTokensPerRun).toBeUndefined();
        expect(loadWorkerConfig({ RUNTIME_SECRET_SEAL_KEY: DEV_SECRET_SEAL_KEY_HEX, RUNTIME_MAX_TOKENS_PER_RUN: '500000' }).maxTokensPerRun).toBe(500_000);
    });
});

describe('loadFleetConfig', () => {
    const { loadFleetConfig, fleetSystemDatabaseOf, platformHostsOf } = jest.requireActual('./config') as typeof import('./config');

    it('RUNTIME_FLEET_HOST_ALLOW: host names, lowercased and once; anything with a scheme, port or path is refused', () => {
        expect(platformHostsOf(undefined)).toEqual([]);
        expect(platformHostsOf(' Kodus-Evidence.s3.us-east-1.amazonaws.com. , kodus-evidence.s3.us-east-1.amazonaws.com,')).toEqual(['kodus-evidence.s3.us-east-1.amazonaws.com']);
        for (const bad of ['https://bucket.s3.amazonaws.com', 'bucket.s3.amazonaws.com:443', 'bucket.s3.amazonaws.com/x', 'localhost', '*.amazonaws.com']) {
            expect(() => platformHostsOf(bad)).toThrow(new Error('RUNTIME_FLEET_HOST_ALLOW must be host names separated by commas (no scheme, port or path)'));
        }
        const env = { RUNTIME_DATABASE_URL: 'postgres://u:p@db:5432/kodus_runtime', RUNTIME_SECRET_SEAL_KEY: Buffer.alloc(32, 7).toString('base64') };
        expect(loadFleetConfig({ ...env, RUNTIME_FLEET_HOST_ALLOW: 'b.s3.us-east-1.amazonaws.com' }).platformHosts).toEqual(['b.s3.us-east-1.amazonaws.com']);
        expect(loadFleetConfig(env).platformHosts).toEqual([]);
        // The fleet's drain is not built: it keeps a fixed id.
        expect(() => loadFleetConfig({ ...env, RUNTIME_EXECUTOR_ID: '@auto' })).toThrow(/runtime-worker only/);
    });

    it('runs its own DBOS system database next to the Runtime one, and holds no agent37 key unless one is given', () => {
        const c = loadFleetConfig({ RUNTIME_DATABASE_URL: 'postgres://u:p@db:5432/kodus_runtime', RUNTIME_SECRET_SEAL_KEY: Buffer.alloc(32, 7).toString('base64') });
        expect(c.systemDatabaseUrl).toBe('postgres://u:p@db:5432/kodus_runtime_fleet');
        expect(c.agent37).toBeUndefined();
        expect(c.installation).toMatch(/^dev-[0-9a-f]{10}$/);
        expect(fleetSystemDatabaseOf('postgres://u:p@db/x')).toBe('postgres://u:p@db/x_fleet');
    });

    // Two dev stacks sharing one agent37 organization each run an orphan pass over the machines tagged with their installation; a shared tag made each destroy the other's fresh hosts.
    it('gives two dev stacks with different hub addresses different installation tags, and keeps an explicit one', () => {
        const env = { RUNTIME_DATABASE_URL: 'postgres://u:p@db:5432/kodus_runtime', RUNTIME_SECRET_SEAL_KEY: Buffer.alloc(32, 7).toString('base64') };
        const a = loadFleetConfig({ ...env, RUNTIME_FLEET_HUB_PUBLIC_URL: 'https://vm-a.example:3410' }).installation;
        const b = loadFleetConfig({ ...env, RUNTIME_FLEET_HUB_PUBLIC_URL: 'https://vm-b.example:3410' }).installation;
        expect(a).not.toBe(b);
        expect(loadFleetConfig({ ...env, RUNTIME_FLEET_HUB_PUBLIC_URL: 'https://vm-a.example:3410' }).installation).toBe(a);
        expect(loadFleetConfig({ ...env, RUNTIME_FLEET_INSTALLATION: 'mine', RUNTIME_FLEET_HUB_PUBLIC_URL: 'https://vm-a.example:3410' }).installation).toBe('mine');
    });

    it('lets each org hold one host before its fair share of a pool holds it back, and reads RUNTIME_FLEET_ORG_MIN_HOSTS', () => {
        const env = { RUNTIME_DATABASE_URL: 'postgres://u:p@db:5432/kodus_runtime', RUNTIME_SECRET_SEAL_KEY: Buffer.alloc(32, 7).toString('base64') };
        expect(loadFleetConfig(env).orgMinHosts).toBe(1);
        expect(loadFleetConfig({ ...env, RUNTIME_FLEET_ORG_MIN_HOSTS: '4' }).orgMinHosts).toBe(4);
        expect(() => loadFleetConfig({ ...env, RUNTIME_FLEET_ORG_MIN_HOSTS: '0' })).toThrow(/RUNTIME_FLEET_ORG_MIN_HOSTS/);
    });

    it('refuses the fake provider, a missing installation and the dev seal key in the production image', () => {
        const prod = { RUNTIME_PRODUCTION_IMAGE: '1', RUNTIME_RELEASE_VERSION: 'r1', RUNTIME_SECRET_SEAL_KEY: Buffer.alloc(32, 7).toString('base64'), RUNTIME_FLEET_HUB_PUBLIC_URL: 'https://hub.example:3410' };
        expect(() => loadFleetConfig(prod)).toThrow(/RUNTIME_FLEET_INSTALLATION/);
        expect(() => loadFleetConfig({ ...prod, RUNTIME_FLEET_INSTALLATION: 'kodus-cloud', RUNTIME_FLEET_FAKE_PROVIDER: '1' })).toThrow(/FAKE_PROVIDER/);
        expect(() => loadFleetConfig({ ...prod, RUNTIME_FLEET_INSTALLATION: 'kodus-cloud', RUNTIME_FLEET_SYSTEM_DATABASE_URL: 'postgres://runtime:runtime@localhost:5442/kodus_runtime' })).toThrow(/must differ/);
        expect(() => loadFleetConfig({ ...prod, RUNTIME_FLEET_INSTALLATION: 'kodus-cloud' })).toThrow(/client certificate/);
    });
});
