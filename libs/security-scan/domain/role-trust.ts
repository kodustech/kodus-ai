/**
 * Who outside the account a role's trust policy lets in. Pure: it reads the
 * policy document and says what it found, never what the caller may do next.
 */
export type OutsideTrust =
    /** Any AWS account, with nothing else asked. */
    | 'anyone'
    /** Any AWS account, behind a condition Kodus does not judge. */
    | 'anyone-conditioned'
    /** GitHub Actions of any repository. */
    | 'github-any'
    /** GitHub Actions of every repository of one owner. */
    | 'github-owner'
    /** A named account other than this one, with no condition. */
    | 'other-account'
    /** A named account other than this one, behind a condition. */
    | 'other-account-conditioned';

type Statement = {
    Effect?: string;
    Principal?: string | Record<string, string | string[]>;
    Condition?: Record<string, Record<string, string | string[]>>;
};

const list = <T>(v: T | T[] | undefined): T[] =>
    v === undefined ? [] : Array.isArray(v) ? v : [v];

const GITHUB = 'token.actions.githubusercontent.com';
/** Conditions that keep a public principal inside a known group. */
const KNOWN_GROUP =
    /^aws:(PrincipalOrgID|PrincipalOrgPaths|PrincipalAccount|PrincipalArn|SourceAccount|SourceOrgID)$/i;
/** Operators that demand a match: a negated or IfExists one lets others in. */
const DEMANDS =
    /^(?:ForAnyValue:)?(?:String|Arn)(?:Equals|Like)(?:IgnoreCase)?$/i;
/** Claims that name the repository, and those that name only its owner. */
const REPOSITORY = /:(repository|repository_id|job_workflow_ref)$/i;
const OWNER = /:(repository_owner|repository_owner_id)$/i;

/** The values each condition demands for the keys that match: any one of a list passes. */
function demanded(s: Statement, key: RegExp): string[][] {
    return Object.entries(s.Condition ?? {})
        .filter(([operator]) => DEMANDS.test(operator))
        .flatMap(([, keys]) => Object.entries(keys))
        .filter(([k]) => key.test(k))
        .map(([, v]) => list(v));
}

/** How far a value reaches: one repository, one owner's, or any. */
const REACH = [undefined, 'github-owner', 'github-any'] as const;
function reach(name: string): number {
    if (!name || /^[^/]*[*?]/.test(name)) return 2;
    return /^[^/]+\/[*?]/.test(name) ? 1 : 0;
}

/** Every condition must hold, so the narrowest decides; a list is as wide as its widest value. */
function github(s: Statement): OutsideTrust | undefined {
    const widest = (values: string[], of: (v: string) => number) =>
        values.length ? Math.max(...values.map(of)) : 2;
    return REACH[
        Math.min(
            2,
            ...demanded(s, /:sub$/i).map((values) =>
                widest(values, (v) =>
                    v.startsWith('repo:')
                        ? reach(v.slice('repo:'.length))
                        : /^[*?]|^$/.test(v)
                          ? 2
                          : 0,
                ),
            ),
            ...demanded(s, REPOSITORY).map((values) => widest(values, reach)),
            ...demanded(s, OWNER).map((values) =>
                widest(values, (v) => Math.max(1, reach(v))),
            ),
        )
    ];
}

/** Names an organization or an account, not a pattern any of them fits. */
const namesGroup = (v: string) =>
    v.startsWith('arn:')
        ? /^arn:[^:]*:[^:]*:[^:]*:\d{12}:/.test(v)
        : /^[^*?]/.test(v);

/** `document` as IAM returns it: JSON, URL-encoded. Throws when it is not. */
export function outsideTrust(document: string, account: string) {
    const policy = JSON.parse(decodeURIComponent(document)) as {
        Statement?: Statement | Statement[];
    };
    const found = new Set<OutsideTrust>();
    for (const s of list(policy.Statement)) {
        if (s.Effect !== 'Allow' || !s.Principal) continue;
        const principal =
            typeof s.Principal === 'string'
                ? { AWS: s.Principal }
                : s.Principal;
        const conditioned = Object.keys(s.Condition ?? {}).length > 0;
        const inGroup = demanded(s, KNOWN_GROUP).some(
            (values) => values.length > 0 && values.every(namesGroup),
        );
        for (const p of list(principal.AWS)) {
            if (p === '*') {
                if (!inGroup)
                    found.add(conditioned ? 'anyone-conditioned' : 'anyone');
                continue;
            }
            const other =
                /^(?:arn:aws[\w-]*:(?:iam|sts)::)?(\d{12})(?::|$)/.exec(p)?.[1];
            if (other && other !== account)
                found.add(
                    conditioned ? 'other-account-conditioned' : 'other-account',
                );
        }
        for (const p of list(principal.Federated))
            if (p.endsWith('/' + GITHUB)) {
                const g = github(s);
                if (g) found.add(g);
            }
    }
    return found;
}
