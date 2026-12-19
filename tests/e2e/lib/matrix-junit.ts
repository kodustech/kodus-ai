import { basename } from 'node:path';
import type { ScenarioResult } from './types.js';

const aliases: Record<string, string> = {
    'upgrade': 'upgrade-n-1-to-n',
    'kody-rules': 'kody-rules-create-and-apply',
};

export function scenarioIds(inputs: string[]): string[] {
    return [
        ...new Set(
            inputs
                .flatMap((input) => input.split(/[,\s]+/))
                .filter(Boolean)
                .map((input) => {
                    const stem = basename(input, '.ts');
                    return aliases[stem] ?? stem;
                }),
        ),
    ];
}

function escapeXml(s: string) {
    return s
        .replace(
            /[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu,
            '',
        )
        .replace(/&/g, '&amp;')
        .replace(/"/g, '&quot;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

export function matrixJUnit(results: ScenarioResult[]): string {
    const cases = results.map((r) => {
        const id = escapeXml(r.scenarioId);
        const stem =
            Object.keys(aliases).find((key) => aliases[key] === r.scenarioId) ??
            r.scenarioId;
        const name = escapeXml(
            [r.cell.target, r.cell.provider, r.cell.license].join(' × ') +
                ': ' +
                r.scenarioId,
        );
        const message = escapeXml(
            String(r.errorMessage ?? r.evidence.skipReason ?? r.status),
        );
        const detail =
            r.status === 'passed'
                ? ''
                : r.status === 'skipped'
                  ? `<skipped message="${message}"/>`
                  : `<failure message="${message}"/>`;
        return `<testcase file="tests/e2e/scenarios/${escapeXml(stem)}.ts" classname="${id}" name="${name}" time="${r.durationMs / 1000}">${detail}</testcase>`;
    });
    return `<?xml version="1.0" encoding="UTF-8"?><testsuites><testsuite name="matrix" tests="${cases.length}" failures="${results.filter((r) => r.status === 'failed' || r.status === 'blocked').length}" skipped="${results.filter((r) => r.status === 'skipped').length}">${cases.join('\n')}</testsuite></testsuites>\n`;
}
