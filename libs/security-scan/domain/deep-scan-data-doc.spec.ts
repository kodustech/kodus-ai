import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
    awsDeniedActions,
    awsPolicies,
    awsPostureActions,
} from '../application/cloud-onboarding';
import {
    IAM_DOC_END,
    IAM_DOC_START,
    renderIamActionsMarkdown,
    renderIamDocBlock,
} from './cloud-iam-doc';

const page = readFileSync(
    join(__dirname, '../../../docs/en/how_to_use/security/deep_scan_data.mdx'),
    'utf8',
);

describe('Deep Scan data page', () => {
    it('carries the IAM block the role template produces', () => {
        const start = page.indexOf(IAM_DOC_START);
        const end = page.indexOf(IAM_DOC_END);
        expect(start).toBeGreaterThan(-1);
        expect(end).toBeGreaterThan(start);
        const inPage = page.slice(start, end + IAM_DOC_END.length);
        if (inPage !== renderIamDocBlock()) {
            throw new Error(
                'The IAM block of docs/en/how_to_use/security/deep_scan_data.mdx differs from the role template. Replace what sits between the markers, markers included, with:\n\n' +
                    renderIamDocBlock(),
            );
        }
    });

    it('names every action the template grants and denies', () => {
        const rendered = renderIamActionsMarkdown();
        const policies = awsPolicies({
            provider: 'aws',
            roleArn: 'arn:aws:iam::123456789012:role/kodus',
            buckets: [],
            modules: { threats: true, governance: true, keys: true },
        } as never);
        const actions = policies.flatMap((p: any) =>
            p.PolicyDocument.Statement.flatMap((s: any) => s.Action),
        );
        for (const action of actions)
            expect(rendered).toContain(`\`${action}\``);
        expect(awsDeniedActions.length).toBeGreaterThan(0);
    });

    it('fails when an action of the template changes', () => {
        awsPostureActions.push('s3:GetObjectTagging-test');
        try {
            expect(renderIamDocBlock()).not.toBe(
                page.slice(
                    page.indexOf(IAM_DOC_START),
                    page.indexOf(IAM_DOC_END) + IAM_DOC_END.length,
                ),
            );
        } finally {
            awsPostureActions.pop();
        }
    });
});
