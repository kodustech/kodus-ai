import {
    CloudTrailClient,
    LookupEventsCommand,
    type Event,
} from '@aws-sdk/client-cloudtrail';
import {
    IAMClient,
    ListRolesCommand,
    ListUsersCommand,
} from '@aws-sdk/client-iam';
import { observedAdvice } from '../domain/advice-guard';
import { attackAgentNames, type NamedResource } from '../domain/attack-agents';
import { moduleFailure, notGranted } from '../domain/cloud-sign-in';
import type { AccountFinding, AccountReport } from './cloud-account';

type Credentials = {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
};

/** IAM and Organizations write their events here, whatever the caller's region. */
const GLOBAL = 'us-east-1';
/** 1,000 names a page, for users and for roles. */
export const MAX_NAME_PAGES = 20;
/** 50 events a page, for each event name. */
export const MAX_EVENT_PAGES = 2;
/**
 * AWS allows two lookups a second for the whole account and region, the
 * customer's own tools included: this read takes at most one.
 */
export const LOOKUP_GAP_MS = 1000;

type Watch = {
    events: string[];
    global?: true;
    /** Whether an event with this name is the one meant. */
    counts?: (request: Record<string, any>) => boolean;
    severity: AccountFinding['severity'];
    title: string;
    detail: string;
    fix: string;
};

/**
 * Actions few teams take and attack agents do. Common ones (a new user, key
 * or role) are left out: alone they say nothing, and every account has them.
 */
const WATCHED: Watch[] = [
    {
        events: ['StopLogging', 'DeleteTrail'],
        severity: 'medium',
        title: 'CloudTrail logging was stopped',
        detail: 'Attackers stop the audit log to hide what comes next. Teams also do it when they replace a trail.',
        fix: 'Check that a trail is recording now and that your team made this change. If it did not, look at what the same caller did next in CloudTrail Event history.',
    },
    {
        events: ['DeleteFlowLogs', 'DeleteResolverQueryLogConfig'],
        severity: 'medium',
        title: 'Network logs were removed',
        detail: 'Attackers turn off flow logs and DNS query logs to hide their traffic. Teams also do it when they rebuild a network.',
        fix: 'Check that your team made this change and that the networks you still use have their logs on. If it did not, look at what the same caller did next in CloudTrail Event history.',
    },
    {
        events: ['ModifySnapshotAttribute'],
        counts: (r) =>
            (r.createVolumePermission?.add?.items ?? []).some(
                (i: { group?: string }) => i?.group === 'all',
            ),
        severity: 'high',
        title: 'A disk snapshot was made public',
        detail: 'Anyone with an AWS account could copy the disk while it was public. This comes from the event history, not from its setting today.',
        fix: 'Open the snapshot’s sharing settings and check it is private now. If it held secrets, rotate them.',
    },
    {
        events: ['CreateServiceSpecificCredential'],
        global: true,
        counts: (r) => /^bedrock/.test(String(r.serviceName ?? '')),
        severity: 'medium',
        title: 'A long-lived Amazon Bedrock key was created',
        detail: 'Whoever holds the key can use AI models at your cost until it expires or is turned off. Attack agents create them to pay for their own work.',
        fix: 'Check that your team created it. If it did not, deactivate the key and the credentials that created it.',
    },
    {
        events: ['LeaveOrganization'],
        global: true,
        severity: 'high',
        title: 'The account left its organization',
        detail: 'Leaving removes the limits and central logs your organization sets on the account.',
        fix: 'Check that your team did this. If it did not, treat the account as compromised.',
    },
];

const pause = (ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
        const stop = () => {
            clearTimeout(timer);
            reject(signal.reason);
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', stop);
            resolve();
        }, ms);
        if (signal.aborted) stop();
        else signal.addEventListener('abort', stop, { once: true });
    });

/** The request of an event that succeeded, or nothing. */
function requestOf(event: Event): Record<string, any> | undefined {
    try {
        const raw = JSON.parse(event.CloudTrailEvent ?? '');
        return raw.errorCode ? undefined : (raw.requestParameters ?? {});
    } catch {
        return undefined;
    }
}

async function iamNames(iam: IAMClient, abortSignal: AbortSignal) {
    const out: NamedResource[] = [];
    let capped = false;
    for (const kind of ['user', 'role'] as const) {
        let Marker: string | undefined;
        let pages = 0;
        do {
            const input = { Marker, MaxItems: 1000 };
            const page =
                kind === 'user'
                    ? await iam
                          .send(new ListUsersCommand(input), { abortSignal })
                          .then((r) => ({
                              next: r.IsTruncated ? r.Marker : undefined,
                              names: (r.Users ?? []).map((u) => ({
                                  name: u.UserName ?? '',
                                  createdAt: u.CreateDate,
                              })),
                          }))
                    : await iam
                          .send(new ListRolesCommand(input), { abortSignal })
                          .then((r) => ({
                              next: r.IsTruncated ? r.Marker : undefined,
                              names: (r.Roles ?? []).map((u) => ({
                                  name: u.RoleName ?? '',
                                  createdAt: u.CreateDate,
                              })),
                          }));
            out.push(...page.names);
            Marker = page.next;
        } while (Marker && ++pages < MAX_NAME_PAGES);
        if (Marker) capped = true;
    }
    return { names: out, capped };
}

/**
 * Traces known attack agents leave: the names they give IAM users and roles,
 * and a few actions in the free 90-day event history. What it finds says when
 * and where, never who: callers, addresses and request contents are read here
 * and not kept. Finding nothing never shows an account is clean.
 */
export async function activity(
    region: string,
    credentials: Credentials,
    abortSignal: AbortSignal,
    report: AccountReport,
    gapMs = LOOKUP_GAP_MS,
) {
    const iam = new IAMClient({ region: GLOBAL, credentials, maxAttempts: 3 });
    const regions = [...new Set([GLOBAL, region])];
    const trails = new Map(
        regions.map((r) => [
            r,
            new CloudTrailClient({ region: r, credentials, maxAttempts: 3 }),
        ]),
    );
    const findings: AccountFinding[] = [];
    try {
        const listed = await iamNames(iam, abortSignal);
        const { matches, ownPrefix } = attackAgentNames(listed.names);
        for (const m of matches.slice(0, 50))
            findings.push({
                module: 'activity',
                source: 'IAM',
                kind: ownPrefix ? 'account' : 'threat',
                severity: ownPrefix ? 'low' : 'high',
                title: 'Name matches the ARTEX attack agents',
                resource: m.name,
                detail: ownPrefix
                    ? 'This account used names that start the same way before these attacks began, so it is most likely yours.'
                    : 'AWS reported that these agents name what they create this way.',
                fix: {
                    text: observedAdvice(
                        'Check whether your team or a security test created it. If not, deactivate its access, then look at what it created and changed in CloudTrail Event history.',
                    ),
                    url: 'https://us-east-1.console.aws.amazon.com/iam/home',
                },
            });

        let capped = listed.capped;
        let first = true;
        for (const w of WATCHED) {
            let count = 0;
            let more = false;
            let last: Date | undefined;
            const seen = new Set<string>();
            for (const r of w.global ? [GLOBAL] : regions)
                for (const name of w.events) {
                    let NextToken: string | undefined;
                    let pages = 0;
                    do {
                        if (!first) await pause(gapMs, abortSignal);
                        first = false;
                        const page = await trails.get(r)!.send(
                            new LookupEventsCommand({
                                LookupAttributes: [
                                    {
                                        AttributeKey: 'EventName',
                                        AttributeValue: name,
                                    },
                                ],
                                MaxResults: 50,
                                NextToken,
                            }),
                            { abortSignal },
                        );
                        for (const e of page.Events ?? []) {
                            const request = requestOf(e);
                            if (!request || (w.counts && !w.counts(request)))
                                continue;
                            count++;
                            seen.add(r);
                            if (e.EventTime && (!last || e.EventTime > last))
                                last = e.EventTime;
                        }
                        NextToken = page.NextToken || undefined;
                    } while (NextToken && ++pages < MAX_EVENT_PAGES);
                    if (NextToken) more = true;
                }
            if (more) capped = true;
            if (count)
                findings.push({
                    module: 'activity',
                    source: 'CloudTrail',
                    kind: 'account',
                    severity: w.severity,
                    title: w.title,
                    resource: [...seen].sort().join(', '),
                    detail: `${w.detail} Seen ${more ? 'at least ' : ''}${count === 1 ? 'once' : count + ' times'} in the last 90 days${last ? ', last on ' + last.toISOString().slice(0, 10) : ''}.`,
                    ...(last && { observedAt: last.toISOString() }),
                    fix: {
                        text: observedAdvice(w.fix),
                        url: `https://${[...seen][0]}.console.aws.amazon.com/cloudtrailv2/home?region=${[...seen][0]}#/events?EventName=${w.events[0]}`,
                    },
                });
        }
        report.activity = {
            regions,
            days: 90,
            ...(capped && { capped: true as const }),
        };
        report.modules.activity = 'read';
    } catch (error) {
        report.modules.activity = moduleFailure(error);
    } finally {
        // What was found before a call broke is still true.
        report.findings.push(...findings);
        iam.destroy();
        for (const t of trails.values()) t.destroy();
    }
}

/** Whether the role holds the grant: one call of each kind. */
export async function activityGranted(
    region: string,
    credentials: Credentials,
    abortSignal: AbortSignal,
) {
    const iam = new IAMClient({ region: GLOBAL, credentials, maxAttempts: 2 });
    const trail = new CloudTrailClient({
        region,
        credentials,
        maxAttempts: 2,
    });
    try {
        await iam.send(new ListUsersCommand({ MaxItems: 1 }), { abortSignal });
        await iam.send(new ListRolesCommand({ MaxItems: 1 }), { abortSignal });
        await trail.send(new LookupEventsCommand({ MaxResults: 1 }), {
            abortSignal,
        });
        return true;
    } catch (error) {
        return notGranted(error);
    } finally {
        iam.destroy();
        trail.destroy();
    }
}
