import { z } from 'zod';
import { selected } from '../domain/scan-analyses';
import type {
    SecurityScanRecord,
    ScanReportedFinding,
} from '../domain/security-scan.types';
import { rankedSample } from './report-sample';

export const policyReviewSchema = z.object({
    summary: z.string().trim().min(1).max(600),
    limitations: z.string().trim().min(1).max(320),
    policies: z
        .array(
            z.object({
                index: z.number().int(),
                summary: z.string().trim().min(1).max(400),
                limitations: z.string().trim().min(1).max(240),
                citations: z.array(z.number().int()).max(4),
            }),
        )
        .min(1)
        .max(3),
});

type RecordEntry = { label: string; source: string; origin: string };
const clean = (s: string) =>
    s.slice(0, 160).toWellFormed().replace(/\s+/g, ' ');

// Only use recorded observations. Repository names and inventory paths stay
// local. Each policy receives its own bounded sample and citation namespace.
export function policyEvidence(
    scan: SecurityScanRecord,
    findings: ScanReportedFinding[],
    report?: SecurityScanRecord['applicationReport'],
    contracts?: SecurityScanRecord['contractReport'],
) {
    const rules = scan.businessPolicies ?? [];
    const analyses = selected(scan);
    const limit = 8;
    const byOrigin = new Map<
        string,
        ReturnType<typeof rankedSample<RecordEntry>>[]
    >();
    let observations = 0;
    const sources = new Map<string, string>();
    function origin(repo: string) {
        if (!sources.has(repo)) sources.set(repo, 'R' + (sources.size + 1));
        return sources.get(repo)!;
    }
    function add(label: string, source: string, ref: string) {
        const entry = { label: clean(label), source, origin: ref };
        observations++;
        let samples = byOrigin.get(ref);
        if (!samples) {
            samples = rules.map((rule) =>
                rankedSample<RecordEntry>(limit, rule),
            );
            byOrigin.set(ref, samples);
        }
        for (const sample of samples) sample.add(entry, entry.label);
    }
    const primary = scan.repository.fullName;
    if (analyses.includes('code')) {
        const ref = origin(primary);
        for (const f of findings)
            add(
                f.title,
                primary + ' · ' + clean(f.filePath) + ':' + f.startLine,
                ref,
            );
    }
    for (const s of report?.sources ?? []) {
        const name = s.repository.fullName;
        if (!scan.includeLinkedRepositories && name !== primary) continue;
        const ref = origin(name);
        if (analyses.includes('supply'))
            for (const p of s.packages)
                add(
                    p.name + '@' + p.version,
                    name + ' · ' + clean(p.path),
                    ref,
                );
        if (analyses.includes('infrastructure'))
            for (const r of s.resources)
                add(
                    r.kind + ' ' + r.name,
                    name + ' · ' + clean(r.path) + (r.line ? ':' + r.line : ''),
                    ref,
                );
    }
    if (analyses.includes('cloud'))
        for (const b of report?.buckets ?? []) {
            add(
                [b.provider ?? 'aws', b.name, b.observed, b.status].join(' '),
                b.environment ?? 'Storage inventory',
                'cloud',
            );
        }
    // What the account read found: the policies can cite the account.
    if (analyses.includes('cloud'))
        for (const a of report?.accounts ?? [])
            for (const f of a.findings)
                add(
                    [f.severity, f.title, f.resource].join(' · '),
                    a.name +
                        (f.code
                            ? ' · ' + clean(f.code.file) + ':' + f.code.line
                            : ''),
                    'cloud',
                );
    if (scan.includeLinkedRepositories && analyses.includes('code'))
        for (const f of contracts?.findings ?? []) {
            const locations = [f.publisher, f.subscriber];
            add(
                'Recorded RabbitMQ contract mismatch · ' + f.missing.join(', '),
                locations
                    .map(
                        (l) =>
                            l.repository.fullName +
                            ' · ' +
                            clean(l.file) +
                            ':' +
                            l.line,
                    )
                    .join(' → '),
                locations.map((l) => origin(l.repository.fullName)).join(' → '),
            );
        }
    const partial = !!(
        observations > limit ||
        report?.partial ||
        contracts?.partial ||
        (scan.includeLinkedRepositories &&
            (sources.size < 2 || (analyses.includes('code') && !contracts)))
    );
    // Round-robin across sources so a large first repository cannot displace
    // every observation from a smaller linked repository.
    const rows = rules.map((rule, index) => {
        const groups = [...byOrigin.values()].map((samples) =>
            samples[index].values(),
        );
        const entries: RecordEntry[] = [];
        for (let i = 0; i < limit && entries.length < limit; i++) {
            const round = rankedSample<RecordEntry>(
                limit - entries.length,
                rule,
            );
            for (const group of groups)
                if (group[i]) round.add(group[i], group[i].label);
            entries.push(...round.values());
        }
        return entries;
    });
    return {
        input: {
            partial,
            policies: rules.map((text, index) => ({
                index,
                text,
                sample: rows[index].map(({ label, origin }, id) => ({
                    id,
                    label,
                    origin,
                })),
            })),
        },
        resolve(raw: unknown) {
            const answer = policyReviewSchema.parse(raw);
            if (answer.policies.length !== rules.length)
                throw Error('Missing policy');
            const policies = rules.map((_, index) => {
                const item = answer.policies.find((p) => p.index === index);
                if (!item) throw Error('Invalid policy index');
                const evidence = [...new Set(item.citations)].map((id) => {
                    const entry = rows[index][id];
                    if (!entry) throw Error('Unknown evidence reference');
                    return { label: entry.label, source: entry.source };
                });
                return {
                    index,
                    summary: evidence.length ? item.summary : '',
                    limitations: item.limitations,
                    evidence,
                };
            });
            return {
                summary: answer.summary,
                limitations: answer.limitations,
                policies,
                sources: [...sources.keys()],
                partial,
            };
        },
    };
}
