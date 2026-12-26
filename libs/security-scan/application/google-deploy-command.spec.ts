import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    googleDeployCommand,
    googleGovernancePermissions,
} from './google-storage-template';

const id = 'c_' + 'b'.repeat(32);
const input = {
    project: 'acme-prod',
    projectNumber: '123',
    pool: 'kodus-abc',
    issuer: 'https://app.example/cloud-identity/' + id,
    id,
    principal: 'principal://iam.googleapis.com/p/subject/' + id,
    buckets: [] as string[],
    governance: true,
};

/** Runs the line in a real shell, with a `gcloud` that writes down its calls. */
function run(
    change: Partial<typeof input> = {},
    { number = '123', exists = false, refuse = '' } = {},
) {
    const dir = mkdtempSync(join(tmpdir(), 'kodus-gcloud-'));
    const log = join(dir, 'log');
    writeFileSync(log, '');
    writeFileSync(
        join(dir, 'gcloud'),
        `#!/bin/sh
case "$*" in
"projects describe"*) echo ${number}; exit;;
*" describe "*) exit ${exists ? 0 : 1};;
esac
${refuse ? `case "$*" in *"${refuse}"*) echo refused >&2; exit 1;; esac` : ''}
printf '%s\\n' "$*" >> ${log}
`,
    );
    writeFileSync(join(dir, 'sleep'), '#!/bin/sh\n');
    for (const f of ['gcloud', 'sleep']) chmodSync(join(dir, f), 0o755);
    const line = googleDeployCommand({ ...input, ...change });
    const { stdout, stderr, status } = spawnSync('bash', ['-c', line], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        encoding: 'utf8',
    });
    return {
        out: stdout + stderr,
        status,
        calls: readFileSync(log, 'utf8').trim().split('\n').filter(Boolean),
    };
}

it('turns on the APIs and grants every read before Kodus can sign in', () => {
    const { calls, out } = run();
    expect(calls[0]).toBe(
        'services enable cloudresourcemanager.googleapis.com iam.googleapis.com --project=acme-prod',
    );
    expect(calls.find((c) => c.includes('KodusGovernance_'))).toContain(
        '--permissions=' + googleGovernancePermissions.join(','),
    );
    expect(
        calls.filter((c) => c.startsWith('projects add-iam-policy-binding')),
    ).toHaveLength(2);
    // The condition arrives whole: only this connection's token is accepted.
    expect(calls.at(-1)).toContain('providers create-oidc kodus');
    expect(calls.at(-1)).toContain(
        `--attribute-condition=assertion.sub == '${id}'`,
    );
    expect(out).toContain('Done.');
});

it('updates what exists instead of failing on it', () => {
    const { calls } = run({}, { exists: true });
    expect(calls.join('\n')).not.toMatch(/ create/);
    expect(calls.at(-1)).toContain('providers update-oidc kodus');
});

it('grants only the listed buckets, and takes back a module that was turned off', () => {
    const { calls } = run(
        { buckets: ['data-one', 'data-two'], governance: false },
        { exists: true },
    );
    expect(
        calls.filter((c) => c.startsWith('storage buckets add-iam')),
    ).toHaveLength(2);
    expect(calls.join('\n')).not.toContain('projects add-iam-policy-binding');
    expect(calls.join('\n')).toMatch(
        /projects remove-iam-policy-binding .*KodusGovernance_/,
    );
});

it('creates nothing when the number is another project’s', () => {
    const { calls, out } = run({}, { number: '999' });
    expect(calls).toEqual([]);
    expect(out).toContain('Nothing was created');
    // Pasting the same line again would not help.
    expect(out).not.toContain('Not finished.');
});

it('stops at a refusal, shows it, and never says it is done', () => {
    const { calls, out, status } = run({}, { refuse: 'roles create' });
    expect(status).not.toBe(0);
    expect(out).toContain('refused');
    expect(out).toContain('Not finished.');
    expect(out).not.toContain('Done.');
    expect(calls.join('\n')).not.toContain('create-oidc');
});

it('is one line that a pasted shell reads whole', () => {
    const line = googleDeployCommand(input);
    expect(line).not.toContain('\n');
    expect(() => execFileSync('bash', ['-n', '-c', line])).not.toThrow();
});
