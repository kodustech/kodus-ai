import * as fs from 'fs';
import * as path from 'path';
import {
    adviceText,
    assertNoUnconditionalOrder,
    findUnconditionalOrders,
    guardReviewProse,
    observedAdvice,
    STATIC_EVIDENCE,
} from './advice-guard';
import * as checks from './repository-checks';

const ROOT = path.join(__dirname, '..');

describe('findUnconditionalOrders', () => {
    it.each([
        ['Remove it from the repository.', ['remove']],
        ['Rotate the key, then remove the file.', ['rotate', 'remove']],
        ['Revoke or rotate it at the provider.', ['revoke', 'rotate']],
        ['Open the file and delete the line.', ['delete']],
        ['Purge it with git filter-repo.', ['rewrite-history']],
        ['Tighten the role and then narrow the policy.', ['narrow', 'tighten']],
        ['Check the job, and disable the permission.', ['disable']],
        ['Drop the permission.', ['drop']],
        ['You should remove the key.', ['remove']],
        ['Please rotate it now.', ['rotate']],
        ['Make sure to delete the bucket.', ['delete']],
        ['We recommend revoking the token.', ['revoke']],
    ])('flags %s', (text, verbs) => {
        expect(findUnconditionalOrders(text).sort()).toEqual([...verbs].sort());
    });
    it.each([
        'If it holds a token, rotate it and remove the file from history.',
        'Not checked: the job. Look at: the workflow.',
        'Do not remove it before a test run.',
        'Removing it from the file does not remove it from Git history.',
        'Pin each action to a full commit SHA.',
        'Anyone with the key can delete objects in the bucket.',
        "Don't remove it yet.",
        'You do not need to remove anything.',
        'The policy lets anyone delete objects.',
        'The role allows anyone to delete the table.',
    ])('leaves %s', (text) => {
        expect(findUnconditionalOrders(text)).toEqual([]);
    });
});

describe('adviceText', () => {
    it('refuses an order without evidence and says what was not checked', () => {
        expect(
            adviceText({
                text: 'Remove id-token: write.',
                unchecked: 'the local action',
                check: 'the action file',
            }),
        ).toBe('Not checked: the local action. Look at: the action file.');
        expect(adviceText({ text: 'Keep it.', order: 'destructive' })).toMatch(
            /^Not checked: /,
        );
    });
    it('keeps the text when evidence backs it or it is a condition', () => {
        const text = 'Rotate the key, then remove the file.';
        expect(
            adviceText({ text, evidence: { kind: 'stored', ref: 'x' } }),
        ).toBe(text);
        const cond = 'If it holds a token, rotate it.';
        expect(adviceText({ text: cond })).toBe(cond);
    });
    it('throws on an order without evidence', () => {
        expect(() => assertNoUnconditionalOrder('Delete it.')).toThrow();
        expect(() =>
            assertNoUnconditionalOrder('Delete it.', {
                kind: 'static',
                ref: 'x',
            }),
        ).not.toThrow();
    });
    it('replaces the sentence of a review that orders a step', () => {
        expect(
            guardReviewProse('Rotate the key. Pin the actions.', 'a', 'b'),
        ).toBe('Not checked: a. Look at: b. Pin the actions.');
    });
});

describe('every builder of fix text goes through the guard', () => {
    const tables = Object.entries(checks).filter(
        ([name]) => /_RULES$/.test(name) && name !== 'COMPOSE_USE_RULES',
    ) as [string, Record<string, { fix: string }>][];

    it('finds the tables', () => {
        expect(tables.map(([n]) => n).sort()).toEqual(
            [
                'AGENT_RULES',
                'CONTAINER_RULES',
                'SAFEGUARD_RULES',
                'SECRET_RULES',
                'SENSITIVE_RULES',
                'TERRAFORM_RULES',
            ].sort(),
        );
    });

    it('no rule orders a destructive step unless it is on the static list with a reason', () => {
        const bad: string[] = [];
        const seen = new Set<string>();
        for (const [name, table] of tables)
            for (const [key, copy] of Object.entries(table)) {
                const id = name + '.' + key;
                seen.add(id);
                const orders = findUnconditionalOrders(copy.fix);
                if (orders.length && !STATIC_EVIDENCE[id])
                    bad.push(id + ': ' + orders.join(','));
            }
        expect(bad).toEqual([]);
        // The list holds only rules that exist and still order something.
        for (const [id, reason] of Object.entries(STATIC_EVIDENCE)) {
            expect(reason.length).toBeGreaterThan(20);
            expect(seen.has(id)).toBe(true);
        }
    });

    it('ruleIssues keeps a safe fix as written and a static one with its evidence', () => {
        const prefix: Record<string, string> = {
            AGENT_RULES: 'agent',
            CONTAINER_RULES: 'container',
            SECRET_RULES: 'secret',
            TERRAFORM_RULES: 'terraform',
        };
        for (const [name, table] of tables) {
            if (!prefix[name]) continue;
            for (const [rule, copy] of Object.entries(table)) {
                const [issue] = checks.ruleIssues(
                    [
                        {
                            repository: { fullName: 'o/r' },
                            resources: [],
                            agentRisks: [{ rule, severity: 'low', path: 'a' }],
                            containerRisks: [
                                { rule, severity: 'low', path: 'a' },
                            ],
                            secretRisks: [{ rule, severity: 'low', path: 'a' }],
                            terraformRisks: [
                                { rule, severity: 'low', path: 'a' },
                            ],
                        } as never,
                    ],
                    (s) =>
                        (s as never as Record<string, never[]>)[
                            prefix[name] === 'agent'
                                ? 'agentRisks'
                                : prefix[name] + 'Risks'
                        ],
                    table as never,
                    prefix[name],
                );
                expect(issue.fix.text).toBe(copy.fix);
            }
        }
    });

    it('the unopened credential file advice orders nothing without a condition', () => {
        for (const [kind, advice] of Object.entries(checks.SENSITIVE_ADVICE))
            expect([kind, findUnconditionalOrders(advice.maybe)]).toEqual([
                kind,
                [],
            ]);
        expect(
            findUnconditionalOrders(
                checks.SENSITIVE_RULES['credential-file-unopened'].fix,
            ),
        ).toEqual([]);
    });

    it('the id-token note orders a removal only for jobs traced in full', () => {
        const untraced = checks.idTokenNoteText({
            total: 2,
            jobs: ['a@w.yml'],
            allTraced: false,
            untraced: ['./.github/actions/x'],
        });
        expect(findUnconditionalOrders(untraced)).toEqual([]);
        expect(untraced).not.toMatch(/remove/i);
        const traced = checks.idTokenNoteText({
            total: 1,
            jobs: ['a@w.yml'],
            allTraced: true,
            untraced: [],
        });
        expect(traced).toContain('Remove it from one job');
    });

    // A file that builds fix text must be listed here, with how it is guarded.
    // Adding a builder file without registering it fails the test below.
    const REGISTRY: Record<string, string> = {
        'domain/repository-checks.ts':
            'rule tables + sensitiveIssues + idTokenNoteText, tested above',
        'domain/fix-queue.ts':
            'NO_FIXED_VERSION through adviceText; row fixes come from the tables',
        'domain/release-gate.ts':
            'concern notes; the live key one through observedAdvice',
        'application/cloud-account.ts':
            'provider text is data; ours has no order',
        'application/cloud-governance.ts': 'orders through observedAdvice',
        'application/cloud-activity.ts': 'orders through observedAdvice',
        'application/cloud-access.ts': 'orders through observedAdvice',
        'application/cloud-network.ts': 'orders through observedAdvice',
        'application/gcp-governance.ts': 'orders through observedAdvice',
        'application/cloud-triage.ts':
            'one literal, no order; the model text is checked in the review',
        'application/inventory-review.ts':
            'post-filter guardReviewOrders on the review prose',
        'application/instruction-review.ts':
            'no order in its literals; scanned below',
        'application/scan-fix-review.ts':
            'no order in its literals; scanned below',
    };

    const sourceFiles = (dir: string): string[] =>
        fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) return sourceFiles(p);
            return /\.ts$/.test(e.name) && !/\.(spec|test)\.ts$/.test(e.name)
                ? [p]
                : [];
        });

    it('every file with a fix: string literal is in the registry', () => {
        const unregistered = sourceFiles(ROOT)
            .map((f) => path.relative(ROOT, f))
            .filter((f) =>
                /\bfix:\s*(?:\{\s*text:\s*)?['"`]/.test(
                    fs.readFileSync(path.join(ROOT, f), 'utf8'),
                ),
            )
            .filter((f) => !REGISTRY[f]);
        expect(unregistered).toEqual([]);
    });

    it('a new builder file that is not registered would be caught', () => {
        const probe = "const x = { fix: 'Remove it.' };";
        expect(/\bfix:\s*(?:\{\s*text:\s*)?['"`]/.test(probe)).toBe(true);
        expect(REGISTRY['domain/not-registered.ts']).toBeUndefined();
    });

    it('no string literal in a registered builder file orders a step, except inside observedAdvice', () => {
        const bad: string[] = [];
        for (const f of Object.keys(REGISTRY)) {
            if (f === 'domain/repository-checks.ts') continue;
            const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
            // The mutation run rewrites the file in place and wraps each
            // literal, so its text is no longer what we wrote.
            if (src.includes('stryMutAct_')) continue;
            // Prompts instruct a model; they are checked by the review guard.
            if (f === 'application/inventory-review.ts') continue;
            for (const m of src.matchAll(/(['"`])((?:\\.|(?!\1).){25,})\1/g)) {
                const before = src.slice(Math.max(0, m.index! - 160), m.index);
                if (/observedAdvice\(\s*$/.test(before)) continue;
                // A model prompt is data for the model, not text a person reads.
                if (/\b(prompt|system|schema|describe)\b/i.test(before))
                    continue;
                if (findUnconditionalOrders(m[2]).length)
                    bad.push(f + ': ' + m[2].slice(0, 80));
            }
        }
        expect(bad).toEqual([]);
    });

    it('observedAdvice keeps an observed order', () => {
        expect(observedAdvice('Delete the key.')).toBe('Delete the key.');
    });
});
