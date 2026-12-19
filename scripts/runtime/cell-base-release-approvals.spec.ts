import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';

// Which jobs of the cell base release run, and in which GitHub environment, for each outcome of its gate. In prod a
// cell release asks for one approval (environment `production`), a release whose pools run its cell asks none, and a
// dispatch (a person, or kodus-infra after an image apply) asks none either. The jobs that only read, build or open a
// PR run in `production-runtime`, which has no reviewer.

const ROOT = resolve(__dirname, '../..');
const read = (f: string) => parse(readFileSync(join(ROOT, '.github/workflows', f), 'utf8'));

type Job = { if?: string; needs?: string | string[]; environment?: string; uses?: string; with?: Record<string, string> };
type Ctx = Record<string, unknown>;

// A small evaluator of the GitHub expressions these workflows use: literals, context paths, ==, !=, &&, ||, !,
// parentheses and always(). && and || return an operand, as GitHub's do.
function evaluate(expr: string, ctx: Ctx): unknown {
    const src = expr.trim().replace(/^\$\{\{([\s\S]*)\}\}$/, '$1');
    const tokens = src.match(/'[^']*'|\|\||&&|==|!=|[()!]|[A-Za-z_][\w.-]*\(\)|[A-Za-z_][\w.-]*|\S/g) ?? [];
    let i = 0;
    const peek = () => tokens[i];
    const lookup = (path: string): unknown =>
        path.split('.').reduce<unknown>((o, k) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[k] : undefined), ctx);
    const primary = (): unknown => {
        const t = tokens[i++];
        if (t === '(') {
            const v = or();
            i++;
            return v;
        }
        if (t === '!') return !truthy(primary());
        if (t.startsWith("'")) return t.slice(1, -1);
        if (t === 'always()') return true;
        if (t === 'true' || t === 'false') return t === 'true';
        return lookup(t) ?? '';
    };
    const cmp = (): unknown => {
        let v = primary();
        while (peek() === '==' || peek() === '!=') {
            const op = tokens[i++];
            const r = primary();
            v = op === '==' ? String(v) === String(r) : String(v) !== String(r);
        }
        return v;
    };
    const and = (): unknown => {
        let v = cmp();
        while (peek() === '&&') {
            i++;
            const r = cmp();
            v = truthy(v) ? r : v;
        }
        return v;
    };
    const or = (): unknown => {
        let v = and();
        while (peek() === '||') {
            i++;
            const r = and();
            v = truthy(v) ? v : r;
        }
        return v;
    };
    return or();
}
const truthy = (v: unknown) => v !== '' && v !== false && v !== undefined && v !== null && v !== 0;

type Scenario = {
    event: 'release' | 'workflow_dispatch';
    stack?: 'prod' | 'qa';
    gate: { proceed?: 'true' | 'false'; image?: '' | 'needed' | 'diverged' };
    /** results of jobs that ran, other than success (an approval refused, a build failed) */
    results?: Record<string, string>;
};

/** Runs the release workflow's job graph like GitHub: a job with no status function needs every job upstream of it to have succeeded. */
function play(s: Scenario) {
    const wf = read('runtime-cell-base-release.yml');
    const jobs: Record<string, Job> = wf.jobs;
    const needsOf = (j: Job) => (j.needs === undefined ? [] : Array.isArray(j.needs) ? j.needs : [j.needs]);
    const result: Record<string, string> = {};
    const env: Record<string, string> = {};
    const outputs: Record<string, Record<string, string>> = {
        changes: { cell: 'true' },
        gate: { proceed: s.gate.proceed ?? 'false', image: s.gate.image ?? '', environment: s.stack ?? 'prod', name: 'kodus-cell-x', version: 'a37-x' },
        build: { outcome: 'built' },
    };
    const inputs = s.event === 'workflow_dispatch' ? { environment: s.stack ?? 'prod' } : {};
    const upstream = (name: string): string[] => needsOf(jobs[name]).flatMap((n) => [n, ...upstream(n)]);
    const pending = Object.keys(jobs);
    while (pending.length) {
        const name = pending.find((n) => needsOf(jobs[n]).every((d) => d in result))!;
        pending.splice(pending.indexOf(name), 1);
        const job = jobs[name];
        const ctx = {
            github: { event_name: s.event },
            inputs,
            needs: Object.fromEntries(needsOf(job).map((d) => [d, { result: result[d], outputs: outputs[d] ?? {} }])),
        };
        const cond = job.if ?? '';
        const statusFree = !/always\(\)/.test(cond);
        const ok = (!statusFree || upstream(name).every((d) => result[d] === 'success')) && (cond === '' || truthy(evaluate(cond, ctx)));
        if (!ok) {
            result[name] = 'skipped';
            continue;
        }
        result[name] = s.results?.[name] ?? 'success';
        // A plain name is the environment itself; only ${{ }} is an expression.
        if (job.environment) env[name] = job.environment.includes('${{') ? String(evaluate(job.environment, ctx)) : job.environment;
        if (job.uses) {
            // A reusable workflow: its one job's environment, from the inputs this job passes.
            const callee = read(job.uses.replace('./.github/workflows/', ''));
            const withInputs = Object.fromEntries(Object.entries(job.with ?? {}).map(([k, v]) => [k, String(evaluate(v, ctx))]));
            const inner = Object.values(callee.jobs as Record<string, Job>)[0];
            env[name] = String(evaluate(inner.environment!, { inputs: withInputs }));
        }
    }
    const ran = Object.keys(result).filter((n) => result[n] !== 'skipped');
    return { ran, env, production: Object.keys(env).filter((n) => env[n] === 'production') };
}

describe('cell base release: one approval per cell', () => {
    it('a release whose pools run its cell runs no production job', () => {
        const r = play({ event: 'release', gate: { proceed: 'false', image: '' } });
        expect(r.ran).toEqual(['changes', 'gate']);
        expect(r.production).toEqual([]);
        expect(r.env.gate).toBe('production-runtime');
    });

    it('a release whose image is from another line asks nobody and ends red', () => {
        const r = play({ event: 'release', gate: { proceed: 'false', image: 'diverged' } });
        expect(r.ran).toEqual(['changes', 'gate', 'not_out']);
        expect(r.production).toEqual([]);
    });

    it('a release that needs its image waits for one approval, then builds it with no reviewer', () => {
        const r = play({ event: 'release', gate: { proceed: 'false', image: 'needed' } });
        expect(r.production).toEqual(['approve']);
        expect(r.ran).toEqual(expect.arrayContaining(['approve', 'image', 'not_out']));
        expect(r.env.image).toBe('production-runtime');
    });

    it('a release whose image is applied waits for one approval, then saves the template and opens the PR with no reviewer', () => {
        const r = play({ event: 'release', gate: { proceed: 'true' } });
        expect(r.production).toEqual(['approve']);
        expect(r.ran).toEqual(expect.arrayContaining(['approve', 'build', 'infra_pr']));
        expect(r.env.build).toBe('production-runtime');
        expect(r.env.infra_pr).toBe('production-runtime');
    });

    it('a dispatch (kodus-infra after the image apply, or a person) asks no approval', () => {
        const r = play({ event: 'workflow_dispatch', gate: { proceed: 'true' } });
        expect(r.ran).not.toContain('approve');
        expect(r.ran).toEqual(expect.arrayContaining(['build', 'infra_pr']));
        expect(r.production).toEqual([]);
    });

    it.each(['failure', 'cancelled'])('an approval that ended %s builds nothing', (outcome) => {
        const withImage = play({ event: 'release', gate: { image: 'needed' }, results: { approve: outcome } });
        expect(withImage.ran).not.toContain('image');
        expect(withImage.ran).toContain('not_out');
        const withTemplate = play({ event: 'release', gate: { proceed: 'true' }, results: { approve: outcome } });
        expect(withTemplate.ran).not.toContain('build');
        expect(withTemplate.ran).not.toContain('infra_pr');
    });

    it('qa never uses the production environments', () => {
        const r = play({ event: 'workflow_dispatch', stack: 'qa', gate: { proceed: 'true' } });
        expect(Object.values(r.env).every((e) => e === 'qa')).toBe(true);
    });
});

describe('cell base image and build: the environment a caller may pick', () => {
    const envOf = (file: string, inputs: Record<string, string>) => {
        const job = Object.values(read(file).jobs as Record<string, Job>)[0];
        return evaluate(job.environment!, { inputs });
    };

    it.each(['runtime-cell-base-image.yml', 'runtime-cell-base.yml'])('%s: production by hand, production-runtime only when asked for prod', (file) => {
        expect(envOf(file, { environment: 'prod' })).toBe('production');
        expect(envOf(file, { environment: 'prod', github_environment: 'production-runtime' })).toBe('production-runtime');
        // Any other name falls back to the approved environment, never a new one with no rule.
        expect(envOf(file, { environment: 'prod', github_environment: 'anything' })).toBe('production');
        expect(envOf(file, { environment: 'qa', github_environment: 'production-runtime' })).toBe('qa');
    });
});
