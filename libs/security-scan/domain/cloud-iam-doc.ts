import {
    awsAccessActions,
    awsActivityActions,
    awsDeniedActions,
    awsGovernanceStatements,
    awsInstanceActions,
    awsKeyStatements,
    awsNetworkActions,
    awsPostureActions,
    awsPostureListActions,
    awsThreatActions,
} from '../application/cloud-onboarding';

/** The markers that fence the generated block in the docs page. */
export const IAM_DOC_START = '{/* iam-actions:start (generated) */}';
export const IAM_DOC_END = '{/* iam-actions:end */}';

type Statement = { Action: string[]; Resource: string };

const rows = (statements: Statement[]) =>
    statements
        .flatMap((s) => s.Action.map((a) => `| \`${a}\` | \`${s.Resource}\` |`))
        .join('\n');

const table = (body: string) =>
    ['| Action | Resource |', '| --- | --- |', body].join('\n');

/**
 * The AWS actions of the read role and its Deny list, as the docs page shows
 * them. Built from the constants the role template is built from, so the page
 * cannot say something the template does not grant.
 */
export function renderIamActionsMarkdown(): string {
    const account = '<account-id>';
    const governance = awsGovernanceStatements.map((s) => ({
        Action: s.Action,
        Resource: s.Resource,
    }));
    const keys = awsKeyStatements(account).map((s) => ({
        Action: s.Action,
        Resource: s.Resource,
    }));
    return [
        '**Storage settings (always).** Bucket configuration, never objects. With a bucket list, the grant names only those buckets and nothing is listed.',
        '',
        table(
            rows([
                {
                    Action: awsPostureActions,
                    Resource: 'arn:aws:s3:::<bucket>',
                },
            ]),
        ),
        '',
        '**Bucket listing (only when no bucket list is given).**',
        '',
        table(rows([{ Action: awsPostureListActions, Resource: '*' }])),
        '',
        "**Threats module (optional).** Findings of the account's security services.",
        '',
        table(rows([{ Action: awsThreatActions, Resource: '*' }])),
        '',
        '**Governance module (optional).** Account summary and who holds the AdministratorAccess policy.',
        '',
        table(rows(governance)),
        '',
        '**Keys module (optional).** Which account owns an access key, and when a key was last used. Metadata only.',
        '',
        table(rows(keys)),
        '',
        '**Server credentials module (optional).** Which EC2 instances still accept IMDSv1, in every region the account has enabled. Never what runs on them.',
        '',
        table(rows([{ Action: awsInstanceActions, Resource: '*' }])),
        '',
        '**Attack agent traces module (optional).** Names of IAM users and roles, and a short list of actions in the free 90-day CloudTrail event history. Callers, addresses and request contents are not kept.',
        '',
        table(rows([{ Action: awsActivityActions, Resource: '*' }])),
        '',
        '**Open to the internet module (optional).** Public addresses, security group rules, and disk snapshots and server images shared with everyone, in every region the account has enabled. Kodus never connects to an address. Load balancers, route tables, network ACLs and database (RDS) snapshots are not read.',
        '',
        table(rows([{ Action: awsNetworkActions, Resource: '*' }])),
        '',
        '**Ways in and alarms module (optional).** Which roles trust someone outside the account, which users have a password and no second factor, keys nobody used in 90 days, and whether CloudTrail and GuardDuty are on in the connection region. Names and dates, never a password or a key.',
        '',
        table(rows([{ Action: awsAccessActions, Resource: '*' }])),
        '',
        '**Always denied.** A Deny policy named `NoData` is attached to the role, so a broader grant added later cannot read or change data.',
        '',
        [
            '| Denied action |',
            '| --- |',
            ...awsDeniedActions.map((a) => `| \`${a}\` |`),
        ].join('\n'),
    ].join('\n');
}

/** The block as it sits in the page, markers included. */
export function renderIamDocBlock(): string {
    return `${IAM_DOC_START}\n${renderIamActionsMarkdown()}\n${IAM_DOC_END}`;
}
