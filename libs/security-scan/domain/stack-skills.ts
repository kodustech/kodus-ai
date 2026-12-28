import type { VulnClass } from './surface/surface.types';

/**
 * Stack skills: short checklists Kodus wrote for each framework, handed to
 * the auditor of one vulnerability class when the repository uses that
 * framework. They live here, in our code: never read from the customer's
 * repository or from the web. Each line names the CWE it looks for, so a
 * finding it leads to can be mapped.
 */
export type StackId =
    | 'nextjs'
    | 'nestjs'
    | 'express'
    | 'django'
    | 'flask'
    | 'fastapi'
    | 'rails'
    | 'laravel'
    | 'spring'
    | 'go'
    | 'graphql'
    | 'aws'
    | 'gcp'
    | 'azure';

const NEST = /(^|\/)nest-cli\.json$|\.controller\.ts$|\.module\.ts$/;
/** What only NestJS names so: Angular calls its modules `*.module.ts` too. */
const NEST_ONLY = /(^|\/)nest-cli\.json$|\.controller\.ts$/;
const ANGULAR = /(^|\/)angular\.json$|\.component\.ts$/;

/** Files whose presence says the repository uses a framework. */
const MARKERS: [StackId, RegExp][] = [
    ['nextjs', /(^|\/)next\.config\.(js|mjs|cjs|ts)$/],
    ['nestjs', NEST],
    ['express', /(^|\/)(app|server)\.(js|ts)$/],
    ['django', /(^|\/)manage\.py$|(^|\/)settings\.py$/],
    ['flask', /(^|\/)(app|wsgi)\.py$/],
    ['fastapi', /(^|\/)(main|api)\.py$/],
    ['rails', /(^|\/)config\/routes\.rb$/],
    ['laravel', /(^|\/)artisan$|(^|\/)routes\/web\.php$/],
    ['spring', /(^|\/)src\/main\/java\/.+Application\.java$/],
    ['go', /(^|\/)go\.mod$/],
    ['graphql', /\.(graphql|gql)$|(^|\/)schema\.graphqls?$/],
    // Cloud: the deploy files of each provider's own tooling.
    [
        'aws',
        /(^|\/)(cdk\.json|serverless\.ya?ml|samconfig\.toml|buildspec\.ya?ml|appspec\.ya?ml)$|(^|\/)\.ebextensions\//,
    ],
    [
        'gcp',
        /(^|\/)(app\.yaml|cloudbuild\.ya?ml|firebase\.json|\.gcloudignore)$/,
    ],
    ['azure', /(^|\/)(host\.json|azure-pipelines\.ya?ml|azure\.yaml)$/],
];

/**
 * The frameworks a repository's tracked files point to. Generic names
 * (app.py, server.js) only count with the framework's own package file
 * beside them, so a plain script is not taken for a web app.
 */
export function detectStacks(files: string[]): StackId[] {
    const has = (re: RegExp) => files.some((f) => re.test(f));
    const python = has(
        /(^|\/)(requirements[\w.-]*\.txt|pyproject\.toml|Pipfile)$/,
    );
    const node = has(/(^|\/)package\.json$/);
    const found = new Set<StackId>();
    for (const [id, re] of MARKERS) {
        if (!has(re)) continue;
        if (['flask', 'fastapi', 'django'].includes(id) && !python) continue;
        if (['express', 'nestjs', 'nextjs'].includes(id) && !node) continue;
        if (id === 'nestjs' && !has(NEST_ONLY) && has(ANGULAR)) continue;
        found.add(id);
    }
    // A NestJS app also has app.ts or server.ts; the more specific wins.
    if (found.has('nestjs') || found.has('nextjs')) found.delete('express');
    if (found.has('django')) found.delete('flask');
    return [...found];
}

type Skill = Partial<Record<VulnClass, string[]>>;

/** Our own notes, per framework and class. Kept short: a lead, not a rule. */
export const STACK_SKILLS: Partial<Record<StackId, Skill>> = {
    nextjs: {
        authz: [
            'Server actions and route handlers are public endpoints: each one must check the session and the ownership of the record it touches, not rely on the page that calls it (CWE-862, CWE-639).',
            'middleware.ts matchers that skip a path leave its API routes unauthenticated (CWE-862).',
        ],
        data_exposure: [
            'Values passed from a server component to a client component are sent to the browser: look for whole records with private fields (CWE-201).',
            'Only NEXT_PUBLIC_ variables reach the browser; a secret under that prefix is public (CWE-201).',
        ],
        ssrf: [
            'Image optimizer remotePatterns with a wildcard host, and fetch() in server code with a user-chosen URL, reach internal addresses (CWE-918).',
        ],
    },
    nestjs: {
        authz: [
            'A guard on the controller class does not cover a route that adds @Public() or its own decorator: check every handler reaches the guard (CWE-862).',
            'A handler that takes an id from params or body must scope the query by the caller’s organization or user (CWE-639).',
        ],
        injection: [
            'createQueryBuilder().where() and query() with template strings, and $where or a raw filter object from the body in Mongoose, are injection points (CWE-89, CWE-943).',
        ],
        data_exposure: [
            'Returning an entity serializes every column unless a DTO or ClassSerializerInterceptor removes the private ones (CWE-201).',
        ],
    },
    express: {
        authz: [
            'Middleware order matters: a router mounted before the auth middleware is public (CWE-862).',
        ],
        injection: [
            'req.query and req.body values reaching a query string, a shell, a template or a path join (CWE-89, CWE-78, CWE-1336, CWE-22).',
        ],
        misconfiguration: [
            'cors({ origin: true, credentials: true }) or a reflected Origin lets any site read authenticated responses (CWE-942).',
        ],
    },
    django: {
        authz: [
            'A view without login_required or permission_classes, and a queryset not filtered by request.user, in views and DRF viewsets (CWE-862, CWE-639).',
        ],
        injection: [
            'raw(), extra(), RawSQL and cursor.execute with string formatting (CWE-89); mark_safe or |safe on user data (CWE-79).',
        ],
        misconfiguration: [
            'DEBUG = True, ALLOWED_HOSTS = ["*"] or a committed SECRET_KEY in the settings that production loads (CWE-489, CWE-798).',
        ],
    },
    flask: {
        injection: [
            'render_template_string with user input is template injection (CWE-1336); text() or execute with f-strings is SQL injection (CWE-89).',
        ],
        misconfiguration: [
            'app.run(debug=True) in code that ships exposes the debugger console (CWE-489).',
        ],
    },
    fastapi: {
        authz: [
            'A route without the auth dependency (Depends) on it or on its router is public (CWE-862).',
        ],
        data_exposure: [
            'A route without response_model returns the whole ORM object, private fields included (CWE-201).',
        ],
    },
    rails: {
        authz: [
            'skip_before_action :authenticate on a controller, and find(params[:id]) not scoped to current_user (CWE-862, CWE-639).',
        ],
        injection: [
            'where("… #{params[...]}"), find_by_sql and order(params[...]) (CWE-89); html_safe and raw on user data (CWE-79).',
            'permit! or permit with role/admin attributes is mass assignment (CWE-915).',
        ],
    },
    laravel: {
        injection: [
            'DB::raw, whereRaw and selectRaw with request input (CWE-89); {!! !!} on user data (CWE-79).',
            'Model::create($request->all()) with $guarded = [] is mass assignment (CWE-915).',
        ],
        authz: [
            'Routes outside the auth middleware group, and policies not called in the controller (CWE-862).',
        ],
    },
    spring: {
        authz: [
            'permitAll() matchers broader than intended, and @PreAuthorize missing on a method other handlers protect (CWE-862).',
        ],
        injection: [
            'String concatenation in @Query, JdbcTemplate or createNativeQuery (CWE-89); SpEL or OGNL evaluated on request input (CWE-917).',
        ],
    },
    go: {
        injection: [
            'fmt.Sprintf into db.Query or exec.Command with user input (CWE-89, CWE-78); text/template where html/template is needed (CWE-79).',
        ],
        ssrf: [
            'http.Get or a client Do with a URL from the request, without an allow-list checked after DNS resolution (CWE-918).',
        ],
        resource_exhaustion: [
            'http.Server without ReadHeaderTimeout, and io.ReadAll on a body without http.MaxBytesReader (CWE-770).',
        ],
    },
    graphql: {
        authz: [
            'Each resolver, not only the query root, must check access to the object it returns; nested fields reach other users’ records (CWE-862, CWE-639).',
        ],
        resource_exhaustion: [
            'No depth or complexity limit lets one query fan out without bound (CWE-770).',
        ],
        data_exposure: [
            'Introspection left on in production lists every type and field (CWE-201).',
        ],
    },
};

// Cloud SDK leads, the same for each provider's own client libraries.
const metadata =
    'A server-side fetch whose URL the caller controls can reach the instance metadata address (169.254.169.254, metadata.google.internal) and read the machine role credentials (CWE-918).';
Object.assign(STACK_SKILLS, {
    aws: {
        ssrf: [metadata],
        authz: [
            'S3 GetObject, PutObject or a presigned URL built with a key or bucket taken from the request, with no check that it belongs to the caller (CWE-639).',
        ],
        secret_identity: [
            'An access key pair passed to the SDK client in code instead of the role the runtime provides (CWE-798); STS AssumeRole with a role ARN the caller chooses (CWE-639).',
        ],
        injection: [
            'A DynamoDB expression or an Athena query built by concatenating request input (CWE-943, CWE-89).',
        ],
    },
    gcp: {
        ssrf: [metadata],
        authz: [
            'A Cloud Storage object or a signed URL named from the request, with no check that it belongs to the caller (CWE-639).',
        ],
        secret_identity: [
            'A service account key file loaded by the code or committed with it, instead of the identity the runtime provides (CWE-798).',
        ],
        injection: [
            'A BigQuery query built by concatenating request input instead of query parameters (CWE-89).',
        ],
    },
    azure: {
        ssrf: [metadata],
        authz: [
            'A blob or a SAS token generated for a container or blob name taken from the request, with no check that it belongs to the caller (CWE-639).',
        ],
        secret_identity: [
            'A storage account key or connection string in code instead of a managed identity (CWE-798).',
        ],
        injection: [
            'A Cosmos DB SQL query built by concatenating request input instead of parameters (CWE-89).',
        ],
    },
} satisfies Partial<Record<StackId, Skill>>);

/** The checklist lines for one class, across the stacks found; empty when none apply. */
export function stackSkillLines(
    stacks: StackId[],
    vulnClass: VulnClass,
): string[] {
    const cloud = new Set<StackId>(['aws', 'gcp', 'azure']);
    const lines = (ids: StackId[]) =>
        ids.flatMap((s) => STACK_SKILLS[s]?.[vulnClass] ?? []);
    const framework = lines(stacks.filter((s) => !cloud.has(s))).slice(0, 6);
    const provider = [
        ...new Set(lines(stacks.filter((s) => cloud.has(s)))),
    ].slice(0, 3);
    return [...framework, ...provider];
}
