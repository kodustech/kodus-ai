import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runFleetCommand } from './fleet-command';
import type { AppliedPool, PoolApplyOutcome, PoolSpecWriter } from './pool-apply';

// `runtime-fleet apply -f <file|dir> [--dry-run]`, the operator's one way to create or change a pool
// (docs/runtime/host-providers.md §5.2): from the deploy pipeline, against the Runtime database.

const POOLS = `kind: HostClass
name: agent37-large-cell
provider: agent37
agent37: { size: 4x16, base: kodus-cell-r42-gvisor }
---
kind: HostPool
name: agent37-eu-perrun
scope: kodus
provider: agent37
lifecycle: perRun
hostClass: agent37-large-cell
admission: { allowOrgs: [org-kodus] }
`;

class RecordingWriter implements PoolSpecWriter {
    readonly applied: AppliedPool[][] = [];
    closed = false;
    async apply(pools: AppliedPool[]): Promise<PoolApplyOutcome[]> {
        this.applied.push(pools);
        return pools.map((p) => ({ poolId: p.poolId, action: 'created' as const, specHash: p.specHash }));
    }
    async close() {
        this.closed = true;
    }
}

function run(argv: string[], poolsFromEnv?: string) {
    const writer = new RecordingWriter();
    const out: string[] = [];
    const err: string[] = [];
    const deps = { writer: async () => writer, out: (l: string) => out.push(l), err: (l: string) => err.push(l), allowFake: false, poolsFromEnv };
    return { writer, out, err, code: runFleetCommand(argv, deps) };
}

const dir = () => {
    const d = mkdtempSync(join(tmpdir(), 'fleet-pools-'));
    mkdirSync(join(d, 'agent37'));
    return d;
};

describe('runtime-fleet apply', () => {
    it("writes every pool of a folder's files, and says what each became", async () => {
        const d = dir();
        writeFileSync(join(d, 'agent37', 'eu.yaml'), POOLS);
        writeFileSync(join(d, 'README.md'), 'not a pool file');
        const r = run(['apply', '-f', d]);
        expect(await r.code).toBe(0);
        expect(r.writer.applied.map((ps) => ps.map((p) => p.poolId))).toEqual([['agent37-eu-perrun']]);
        expect(r.out).toEqual([expect.stringMatching(/^created agent37-eu-perrun \(spec [0-9a-f]{16}\)$/)]);
        expect(r.writer.closed).toBe(true);
    });

    it('a file with one bad document writes nothing and fails, naming the file and the problem', async () => {
        const d = dir();
        writeFileSync(join(d, 'eu.yaml'), POOLS);
        writeFileSync(join(d, 'us.yaml'), POOLS.replace('agent37-eu-perrun', 'agent37-us-perrun').replace('hostClass: agent37-large-cell', 'hostClass: agent37-xlarge'));
        const r = run(['apply', '-f', d]);
        expect(await r.code).toBe(1);
        expect(r.writer.applied).toEqual([]);
        expect(r.err.join('\n')).toMatch(/us\.yaml#2: .*agent37-xlarge/);
    });

    it('--dry-run checks the files and writes nothing', async () => {
        const d = dir();
        writeFileSync(join(d, 'eu.yml'), POOLS);
        const r = run(['apply', '--dry-run', '-f', d]);
        expect(await r.code).toBe(0);
        expect(r.writer.applied).toEqual([]);
        expect(r.out).toEqual([expect.stringMatching(/^valid agent37-eu-perrun \(spec [0-9a-f]{16}\)$/)]);
    });

    it('a YAML file that does not parse, a path that does not exist, or no -f at all is refused with the usage', async () => {
        const d = dir();
        writeFileSync(join(d, 'broken.yaml'), 'kind: [HostPool');
        for (const argv of [['apply', '-f', join(d, 'broken.yaml')], ['apply', '-f', join(d, 'missing')], ['apply'], ['destroy-everything']]) {
            const r = run(argv);
            expect(await r.code).not.toBe(0);
            expect(r.writer.applied).toEqual([]);
            expect(r.err.length).toBeGreaterThan(0);
        }
    });

    describe('pools from RUNTIME_FLEET_POOLS (no file in the image, e.g. an ECS one-off task)', () => {
        it('with no -f, applies the documents of the variable exactly as the same file would', async () => {
            const d = dir();
            writeFileSync(join(d, 'eu.yaml'), POOLS);
            const fromFile = run(['apply', '-f', d]);
            const fromEnv = run(['apply'], POOLS);
            expect(await fromEnv.code).toBe(0);
            expect(await fromFile.code).toBe(0);
            expect(fromEnv.writer.applied).toEqual(fromFile.writer.applied);
            expect(fromEnv.out).toEqual(fromFile.out);
            expect(fromEnv.writer.closed).toBe(true);
        });

        it('accepts JSON, and --dry-run with the variable writes nothing', async () => {
            const json = JSON.stringify({ kind: 'HostClass', name: 'agent37-large-cell', provider: 'agent37', agent37: { size: '4x16', base: 'kodus-cell-r42-gvisor' } });
            const pool = POOLS.split('---')[1];
            const r = run(['apply', '--dry-run'], `${json}\n---${pool}`);
            expect(await r.code).toBe(0);
            expect(r.writer.applied).toEqual([]);
            expect(r.out).toEqual([expect.stringMatching(/^valid agent37-eu-perrun \(spec [0-9a-f]{16}\)$/)]);
        });

        it('a document the schema refuses writes nothing and names the variable, with the same error a file gets', async () => {
            const bad = POOLS.replace('hostClass: agent37-large-cell', 'hostClass: agent37-xlarge');
            const d = dir();
            writeFileSync(join(d, 'eu.yaml'), bad);
            const fromFile = run(['apply', '-f', join(d, 'eu.yaml')]);
            const fromEnv = run(['apply'], bad);
            expect(await fromEnv.code).toBe(1);
            expect(await fromFile.code).toBe(1);
            expect(fromEnv.writer.applied).toEqual([]);
            expect(fromEnv.err).toEqual(fromFile.err.map((l) => l.replace(join(d, 'eu.yaml'), 'RUNTIME_FLEET_POOLS')));
            expect(fromEnv.err.join('\n')).toMatch(/RUNTIME_FLEET_POOLS#2: .*agent37-xlarge/);
        });

        it('YAML that does not parse is refused without echoing the content', async () => {
            const r = run(['apply'], 'kind: [HostPool secret-ref-value');
            expect(await r.code).toBe(1);
            expect(r.writer.applied).toEqual([]);
            expect(r.err).toEqual([expect.stringMatching(/^RUNTIME_FLEET_POOLS: not valid YAML/)]);
            expect(r.err.join('\n')).not.toContain('secret-ref-value');
        });

        it('-f wins over the variable: the files are applied and the variable is not read', async () => {
            const d = dir();
            writeFileSync(join(d, 'eu.yaml'), POOLS);
            const r = run(['apply', '-f', d], 'kind: [not even yaml');
            expect(await r.code).toBe(0);
            expect(r.writer.applied.map((ps) => ps.map((p) => p.poolId))).toEqual([['agent37-eu-perrun']]);
        });

        it('neither -f nor the variable (or a blank one) is refused, saying both ways', async () => {
            for (const env of [undefined, '', '  \n']) {
                const r = run(['apply'], env);
                expect(await r.code).toBe(2);
                expect(r.writer.applied).toEqual([]);
                expect(r.err.join('\n')).toMatch(/-f <file\|dir>/);
                expect(r.err.join('\n')).toMatch(/RUNTIME_FLEET_POOLS/);
            }
        });
    });
});
