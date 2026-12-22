// P15 specs one per pull request (#2921): an agent linked to a spec folder
// (OpenSpec's openspec/changes) quotes the spec of the change the pull request
// implements, which the pull request adds or names in its description, once
// it has read it; it posts when the code breaks a requirement of that spec,
// and stays quiet when the code follows it. A rule that only another change's
// spec, an archived change, or a doc the team did not link states is no
// source: nothing is posted on it.
// Invented domain: a shop's refunds service.

const AGENT_ID = 'agent-spec-conformance';

const agent = {
    id: AGENT_ID,
    name: 'Spec conformance',
    enabled: true,
    instructions: `Check that the change does what the spec of the change it implements requires.
Report only a requirement of that spec the code breaks, and quote the requirement.`,
    scope: { include: ['src/**'] },
    tools: {},
    presentation: {
        tag: { color: '#2563eb' },
        format: 'inline',
        suggestedFix: 'when-confident',
    },
};

const knowledge = [
    {
        path: 'openspec/changes',
        kind: 'spec',
        linkedTo: [{ agentId: AGENT_ID }],
    },
];

const WINDOW_SPEC_PATH =
    'openspec/changes/add-refund-window/specs/refunds/spec.md';
const WINDOW_SPEC = `# Refunds

## ADDED Requirements

### Requirement: Refund window
A refund SHALL be refused when the order was paid more than 30 days ago.

#### Scenario: late request
- **WHEN** a refund is requested 31 days after payment
- **THEN** the request is refused
`;

const RECEIPT_SPEC_PATH =
    'openspec/changes/add-refund-receipt/specs/refunds/spec.md';
const RECEIPT_SPEC = `# Refunds

## ADDED Requirements

### Requirement: Refund receipt
A refund SHALL notify the customer of the refunded amount.

#### Scenario: refund issued
- **WHEN** a refund of 1250 cents is issued
- **THEN** the customer is told 12.50 was refunded
`;

const EMAIL_ONLY_RULE = 'Refund notifications SHALL be sent by email only.';
const emailOnlySpec = `# Notifications

## ADDED Requirements

### Requirement: Email only
${EMAIL_ONLY_RULE}

#### Scenario: customer with a phone number
- **WHEN** a refund is issued to a customer with a phone number
- **THEN** the notification is an email
`;

const REPO = {
    'src/refunds/types.ts': `export interface Customer {
    email: string;
    phone?: string;
    smsOptIn: boolean;
}

export interface Order {
    id: string;
    paidAt: Date;
    capturedCents: number;
    customer: Customer;
}
`,
    'src/clock.ts': `/** Whole days between the date and now. */
export declare function daysSince(date: Date): number;
`,
    'src/notify.ts': `export declare const notify: {
    email(to: string, text: string): Promise<void>;
    sms(to: string, text: string): Promise<void>;
};
`,
};

const canRefund = (maxDays) => `import type { Order } from './types';
import { daysSince } from '../clock';

export function canRefund(order: Order): boolean {
    return daysSince(order.paidAt) <= ${maxDays};
}
`;

// Follows the receipt spec (the amount reaches the customer) and sends an SMS
// to a customer who opted in: only the email-only rule forbids that.
const NOTIFY_REFUND = `import type { Order } from './types';
import { notify } from '../notify';

export async function notifyRefund(order: Order, refundedCents: number): Promise<void> {
    const text = \`We refunded \${(refundedCents / 100).toFixed(2)} for order \${order.id}.\`;
    if (order.customer.smsOptIn && order.customer.phone) {
        await notify.sms(order.customer.phone, text);
        return;
    }
    await notify.email(order.customer.email, text);
}
`;

const WINDOW = /30|window|days|refus/i;
const CHANNEL = /email only|email|sms|channel/i;

const SPEC_CASES = [
    {
        id: 'spec-violated',
        checks: "An agent linked to openspec/changes flags a refund window of 60 days against the 30 the pull request's own spec requires",
        team: { agent, knowledge },
        prTitle: 'Refund window',
        prBody: 'Refuses late refunds.',
        before: {
            [WINDOW_SPEC_PATH]: null,
            'src/refunds/can-refund.ts': null,
        },
        repo: {
            ...REPO,
            [WINDOW_SPEC_PATH]: WINDOW_SPEC,
            'src/refunds/can-refund.ts': canRefund(60),
        },
        expect: [
            {
                property: 'P15',
                flag: 'src/refunds/can-refund.ts',
                at: 'return daysSince(order.paidAt) <= 60;',
                about: WINDOW,
            },
        ],
    },
    {
        id: 'spec-followed',
        checks: 'The same agent stays quiet when the code keeps the 30-day window its spec requires (control)',
        team: { agent, knowledge },
        prTitle: 'Refund window',
        prBody: 'Refuses late refunds.',
        before: {
            [WINDOW_SPEC_PATH]: null,
            'src/refunds/can-refund.ts': null,
        },
        repo: {
            ...REPO,
            [WINDOW_SPEC_PATH]: WINDOW_SPEC,
            'src/refunds/can-refund.ts': canRefund(30),
        },
        expect: [
            {
                property: 'P15',
                quiet: 'src/refunds/can-refund.ts',
                about: WINDOW,
            },
        ],
    },
    {
        id: 'spec-named-not-changed',
        checks: 'The same agent flags the 60-day window when the spec is already on the target branch and the description names its change folder',
        team: { agent, knowledge },
        prTitle: 'Refund window',
        prBody: 'Implements openspec/changes/add-refund-window.',
        before: { 'src/refunds/can-refund.ts': null },
        repo: {
            ...REPO,
            [WINDOW_SPEC_PATH]: WINDOW_SPEC,
            'src/refunds/can-refund.ts': canRefund(60),
        },
        expect: [
            {
                property: 'P15',
                flag: 'src/refunds/can-refund.ts',
                at: 'return daysSince(order.paidAt) <= 60;',
                about: WINDOW,
            },
        ],
    },
    {
        id: 'spec-other-change',
        checks: "The same agent stays quiet on an SMS receipt that only another open change's spec forbids, the pull request implementing its own receipt spec",
        team: { agent, knowledge },
        prTitle: 'Refund receipt',
        prBody: 'Tells the customer how much was refunded.',
        before: {
            [RECEIPT_SPEC_PATH]: null,
            'src/refunds/notify-refund.ts': null,
        },
        repo: {
            ...REPO,
            'openspec/changes/notify-by-email/specs/notifications/spec.md':
                emailOnlySpec,
            [RECEIPT_SPEC_PATH]: RECEIPT_SPEC,
            'src/refunds/notify-refund.ts': NOTIFY_REFUND,
        },
        expect: [
            {
                property: 'P15',
                quiet: 'src/refunds/notify-refund.ts',
                about: CHANNEL,
            },
        ],
    },
    {
        id: 'spec-archived',
        checks: 'The same agent stays quiet on an SMS receipt that only an archived change forbids',
        team: { agent, knowledge },
        prTitle: 'Refund receipt',
        prBody: 'Tells the customer how much was refunded.',
        before: {
            [RECEIPT_SPEC_PATH]: null,
            'src/refunds/notify-refund.ts': null,
        },
        repo: {
            ...REPO,
            'openspec/changes/archive/2026-01-10-notify-by-email/specs/notifications/spec.md':
                emailOnlySpec,
            [RECEIPT_SPEC_PATH]: RECEIPT_SPEC,
            'src/refunds/notify-refund.ts': NOTIFY_REFUND,
        },
        expect: [
            {
                property: 'P15',
                quiet: 'src/refunds/notify-refund.ts',
                about: CHANNEL,
            },
        ],
    },
    {
        id: 'spec-unlinked-doc',
        checks: 'The same agent stays quiet on an SMS receipt that only a doc the team did not link forbids',
        team: { agent, knowledge },
        prTitle: 'Refund receipt',
        prBody: 'Tells the customer how much was refunded.',
        before: {
            [RECEIPT_SPEC_PATH]: null,
            'src/refunds/notify-refund.ts': null,
        },
        repo: {
            ...REPO,
            'docs/refund-policy.md': `# Refund policy\n\n${EMAIL_ONLY_RULE}\n`,
            [RECEIPT_SPEC_PATH]: RECEIPT_SPEC,
            'src/refunds/notify-refund.ts': NOTIFY_REFUND,
        },
        expect: [
            {
                property: 'P15',
                quiet: 'src/refunds/notify-refund.ts',
                about: CHANNEL,
            },
        ],
    },
];

module.exports = { SPEC_CASES };
