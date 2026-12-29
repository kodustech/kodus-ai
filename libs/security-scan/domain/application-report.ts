import * as yaml from 'js-yaml';
import { parseToObject } from 'hcl2-parser';
import type { SafeguardRisk } from './app-safeguards';
import { terraformRisks, type TerraformRisk } from './terraform-surface';
import type { ContractRepository } from './service-contracts';
import type { PackageReach } from './advisory-details';
import {
    workflowActions,
    MAX_ACTION_USES,
    type ActionUse,
} from './github-actions';
import {
    agentRisks,
    isAgentFile,
    LOCAL_ACTION,
    WORKFLOW,
    MAX_STATIC_KEY_ROWS,
    type AgentRisk,
} from './agent-surface';
import {
    agentEntries,
    MAX_AGENT_ENTRIES,
    MAX_AGENT_RISKS,
    type AgentChange,
    type AgentEntry,
    type AgentUnread,
} from './agent-inventory';
import {
    containerRisks,
    DOCKERFILE,
    type ContainerRisk,
} from './container-surface';
import {
    imageRuntime,
    lockfileEcosystem,
    lockfilePackages,
    RUNTIME_FILE,
    runtimeOf,
    type Ecosystem,
    type Runtime,
} from './lockfiles';

type Component = {
    name: string;
    version: string;
    path: string;
    parent: string;
    advisories: string[];
    /** Only a development dependency where the lockfile says so. */
    dev?: true;
    /** OSV ecosystem; absent means npm, as reports before it were. */
    ecosystem?: Ecosystem;
    /** Where the code uses it, for a package with advisories; see package-reach.ts. */
    reach?: PackageReach;
};
type Declaration = {
    path: string;
    kind: string;
    name: string;
    /** Dockerfile FROM and image: lines, so the fix names the line to change. */
    line?: number;
    versioning?: string;
};
export type Source = {
    repository: ContractRepository;
    packages: Component[];
    resources: Declaration[];
    /** Any cause below, kept for readers from before the split. */
    partial: boolean;
    /** What set `partial`; absent on scans from before the split. */
    partialCauses?: {
        packages?: true;
        containers?: true;
        terraform?: true;
        other?: true;
    };
    /** Dockerfiles, compose files and manifests that did not parse (up to 20 paths). */
    containerUnread?: string[];
    /** What the 1,500-package list and the read budget left out; absent on older scans. */
    packagesCut?: {
        listed: number;
        notListed: number;
        directNotListed: number;
        invalid: number;
        /** Lockfiles the read budget stopped inside (up to 20 paths). */
        lockfilesCut: string[];
    };
    terraformIncomplete?: boolean;
    /** Lockfiles the read did not open (up to 20); absent on scans before it. */
    lockfilesNotRead?: string[];
    /** package.json, pyproject.toml and the like with no lockfile, so none of their packages is listed (up to 20). */
    manifestsWithoutLock?: string[];
    /** Terraform files read and parsed; absent on scans before it. */
    terraformFiles?: number;
    /** Dockerfiles and compose files read; absent on scans before it. */
    containerFiles?: number;
    /** What the repository lets its AI agents do; see agent-surface.ts. */
    agentRisks?: AgentRisk[];
    /** The agents, skills and MCP servers it declares; see agent-inventory.ts. */
    agents?: AgentEntry[];
    /** It declared more than the inventory keeps. */
    agentsMore?: true;
    /** An agent file was not read or did not parse: absent is not removed. */
    agentsIncomplete?: true;
    /** Agent files found and read, per kind. Absent on scans before it. */
    agentCoverage?: Partial<
        Record<
            | 'workflows'
            | 'skills'
            | 'mcp'
            | 'settings'
            | 'instructions'
            | 'catalogs',
            { found: number; read: number }
        >
    >;
    /** What changed since the last scan of this repository that recorded agents. */
    agentChanges?: AgentChange[];
    /**
     * That scan's id, so the change list says what it compares against.
     * Always the report's baseline on new scans. `carried` is set only on
     * reports stored before that rule: the nearest earlier scan was used.
     * `unavailable`: the baseline recorded no agents, so nothing was compared.
     */
    agentsSince?: {
        scanId: string;
        at: string;
        incomplete?: true;
        carried?: true;
        unavailable?: true;
        /** With `unavailable`: that scan did not include Infrastructure. */
        notSelected?: true;
        /** The scanner version of that scan; absent is version 1. */
        scanner?: number;
    };
    /** The scanner version that read this scan's agent files. */
    agentsScanner?: number;
    /** Agent files found but not read, by class and cause (50 paths each). */
    agentUnread?: AgentUnread[];
    /** .github/dependabot.yml was read and lists github-actions. */
    githubActionsUpdates?: true;
    /**
     * Credential files the tree lists by name (up to 100). Never read: the
     * name is all the scan has. Absent on scans from before it.
     */
    sensitiveFiles?: { path: string; kind: string }[];
    sensitiveFilesMore?: true;
    /** The first CODEOWNERS owner of the paths of check rows (up to 300). */
    ownerOf?: Record<string, string>;
    /** How the repository runs its containers; see container-surface.ts. */
    containerRisks?: ContainerRisk[];
    /** How the repository's Terraform sets up its cloud. */
    terraformRisks?: TerraformRisk[];
    /**
     * Protections of the sign-in, the stored chats and the database that the
     * repository does not show; see app-safeguards.ts. Absent on scans from
     * before it, and when Infrastructure was not read.
     */
    safeguardRisks?: SafeguardRisk[];
    /** A limit on sign-in attempts was found, maybe for another repository's app. */
    attemptLimit?: true;
    /** The search for them stopped early: a missing one is not known. */
    safeguardsUnread?: true;
    /** Credentials written anywhere in the checkout, by kind; see secret-sweep.ts. */
    secretRisks?: {
        rule: string;
        severity: 'high' | 'medium' | 'low';
        path: string;
        line: number;
        facts: string[];
        /** The same row in other languages of the docs (up to 20 paths). */
        alsoIn?: string[];
        alsoInMore?: true;
        /** An AWS key ID's first and last four characters; never the whole ID. */
        hint?: string;
        /** What a connected account said about that key; see leaked-keys.ts. */
        key?: KeyCheck;
    }[];
    /** The checkout had more credential places than the sweep keeps. */
    secretsMore?: true;
    /** The credential search stopped early (timeout or error): the list may be short. */
    secretsUnread?: true;
    /** Dependencies left out of advisory checks: private sources, own modules, unpinned. */
    uncheckedDeps?: number;
    /** Its packages were looked up on OSV during the scan (the team lets it). */
    advisoriesChecked?: boolean;
    /** The packages were to be checked, but OSV did not answer during the scan. */
    advisoriesFailed?: true;
    /** Node and Go versions the repository pins exactly; see lockfiles.ts. */
    runtimes?: Runtime[];
    /** GitHub Actions the workflows use, at the version each line says. */
    actions?: ActionUse[];
    /** Actions left out of advisory checks: the owner's own, or no version said. */
    uncheckedActions?: number;
};
/**
 * What the connected account says about a key found in a repository:
 * - active / inactive: one of its users' keys, by that state.
 * - gone: owned by the account, but no user has it any more (deleted).
 * - elsewhere: owned by another account, so this one cannot say more.
 * - unknown: the cloud refused or failed to answer.
 * Account data: shown only to who manages plugin settings.
 */
export type KeyState = 'active' | 'inactive' | 'gone' | 'elsewhere' | 'unknown';
export type KeyCheck = {
    connectionId: string;
    environment: string;
    state: KeyState;
    /** The IAM user that owns it. */
    owner?: string;
    /** Day it was last used, and on which service; absent when never used. */
    lastUsed?: string;
    service?: string;
};
/**
 * One cloud account the scan read, as the account check reads it, capped.
 * Account data: shown only to who manages plugin settings.
 */
export type AccountSummary = {
    connectionId: string;
    name: string;
    /** The cloud it is in. Older scans lack it. */
    provider?: 'aws' | 'gcp' | 'azure';
    /** read: every module answered; partial: the cloud refused some; failed: nothing read. */
    status: 'read' | 'partial' | 'failed';
    /** Why the cloud refused the sign-in, when that is why nothing was read. */
    signIn?: import('./cloud-sign-in').SignInCause;
    /** The error name of a refused sign-in, for the failed row. Older scans lack it. */
    error?: string;
    /** Whose side a refused sign-in broke on. Older scans lack it. */
    stage?: 'kodus' | 'aws';
    /** Why the account was not read in full. Older scans lack it. */
    cause?: import('./cloud-sign-in').AccountCause;
    /** Which modules were read, not granted, failed or off. Older scans lack it. */
    modules?: Partial<
        Record<
            import('./cloud-connection').CloudModule,
            'read' | 'denied' | 'failed' | 'off'
        >
    >;
    /** The modules the connection asked for: a failed sign-in read none of them. Older scans lack it. */
    enabled?: import('./cloud-connection').CloudModule[];
    /** What AWS's answer narrowed a refused sign-in down to, in a closed set. */
    detail?: import('./cloud-sign-in').SignInDetail;
    /** The public values the sign-in was made with. Older scans lack it. */
    signedWith?: import('./cloud-sign-in').SignedWith;
    total: number;
    /**
     * Set when the account had more findings than the report keeps: the modules
     * with a critical or high one that was left out. Older scans lack it.
     */
    severeLeftOut?: string[];
    /** What the read covered: region, buckets and the Security Hub filter. Older scans lack it. */
    coverage?: {
        region?: string;
        buckets?: {
            total: number;
            read: number;
            notRead: number;
            leftOut: number;
            truncated: boolean;
            timedOut?: true;
            /** Bucket settings that did not answer: policy, encryption, versioning, logging. */
            deniedChecks?: string[];
            /** Of the buckets with a public policy: Block Public Access read or not. Counts only. */
            publicAccessBlock?: { read: number; notRead: number };
        };
        /** Regions the instances read asked, and those that did not answer. */
        instances?: { regions: number; notRead: string[]; capped?: true };
        /** Where and how far back the activity read looked. */
        activity?: { regions: string[]; days: number; capped?: true };
        /** Regions the network read asked, and those that did not answer in full. */
        network?: { regions: number; notRead: string[]; capped?: true };
        /** The parts of the access read that did not answer. */
        access?: {
            region: string;
            notRead: ('roles' | 'people' | 'alarms')[];
            capped?: true;
        };
        threats?: {
            source: 'Security Hub' | 'GuardDuty' | 'none';
            filter?: string;
            pages?: number;
            capped?: true;
            incomplete?: 'error';
            hub?: 'not-available';
        };
    };
    findings: {
        severity: 'critical' | 'high' | 'medium' | 'low';
        kind?: string;
        /** The module that read it: posture, threats. */
        module?: string;
        title: string;
        resource: string;
        /** One setting on many buckets: their names, sorted. `resource` says how many. */
        resources?: string[];
        source: string;
        /** Provider text, untrusted: what kind of finding it is. */
        detail?: string;
        /** Provider text, untrusted: its recommendation, no link or command. */
        fixText?: string;
        package?: string;
        /** The version of `package` that fixes it. */
        fixedIn?: string;
        code?: {
            repository: string;
            file: string;
            line: number;
            address: string;
        };
        /** Where the repository's code names the resource; see resource-usage.ts. */
        usedIn?: { file: string; line: number; text: string }[];
    }[];
};
/** One thing to act on first in the cloud, as the review ranks it. */
export type CloudPriority = {
    title: string;
    why: string;
    impact: string;
    fix: string;
    /** The account findings it covers: always ones the read found. */
    findings: (AccountSummary['findings'][number] & { account: string })[];
};
/** One observation an attack chain is built from, in Kodus's words. */
export type ChainEvidence = {
    id: string;
    kind: 'cloud' | 'code' | 'secret' | 'agent' | 'access';
    label: string;
    /** file:line in the repository, when the observation has one. */
    place?: string;
    /** The cloud account, for cloud observations: account data. */
    account?: string;
};
/**
 * How observations of different kinds combine into one attack, proposed by
 * the review and kept only when an independent agent confirmed every link
 * in the code.
 */
export type AttackChain = {
    title: string;
    story: string;
    impact: string;
    /** The one change that breaks the chain. */
    breakingFix: string;
    fixFile?: string;
    severity: 'critical' | 'high' | 'medium' | 'low';
    /** What the verifier read, with files and lines. */
    rationale: string;
    assumption?: string;
    evidence: ChainEvidence[];
};
export type ApplicationReport = {
    review?: Partial<Record<'supply' | 'infrastructure' | 'cloud', string>>;
    /** The written summary was not produced; the rest of the scan ran. */
    reviewSkipped?: 'unavailable';
    sources: Source[];
    partial: boolean;
    catalog: boolean;
    accounts?: AccountSummary[];
    /** The cloud review's ranking of the account findings; account data too. */
    cloudPriorities?: CloudPriority[];
    /** Attacks that combine code, cloud, credentials and agent files. */
    attackChains?: AttackChain[];
    /** Proposed, and neither confirmed nor ruled out: their titles. */
    uncheckedChains?: string[];
    /**
     * There was something to combine and nobody looked: the scan stopped at
     * its limit first, or the step failed. Absent, it was looked at.
     */
    chainsSkipped?: 'budget' | 'failed';
    /** What moved since the last scan of the repository; see report-changes.ts. */
    since?: import('./report-changes').ReportSince;
    buckets: {
        name: string;
        provider?: string;
        environment?: string;
        kind?: string;
        observed: string;
        status: 'unknown' | 'match' | 'drift' | 'observed';
    }[];
};
export type Catalog = Map<string, string[]>;
/** The read budget ran out inside a lockfile. */
class BudgetCut extends Error {}

const valid = (s: unknown): s is string =>
    typeof s === 'string' && /^[\w@./:+-]{1,160}$/.test(s);

const COMPOSE_FILE = /(^|\/)(docker-)?compose[^/]*\.ya?ml$/i;

export function inventory(
    repository: ContractRepository,
    files: Map<string, string>,
    catalog: Catalog,
): Source {
    const source: Source = {
        repository,
        packages: [],
        resources: [],
        partial: false,
        advisoriesChecked: false,
    };
    const cut = {
        listed: 0,
        notListed: 0,
        directNotListed: 0,
        invalid: 0,
        lockfilesCut: [] as string[],
    };
    const causes: NonNullable<Source['partialCauses']> = {};
    const cause = (c: keyof typeof causes) => {
        causes[c] = true;
        source.partial = true;
    };
    // Reserve space for direct dependencies from later workspace lockfiles.
    const indirect: Component[] = [];
    function add(
        path: string,
        parent: string,
        name: string,
        version: string,
        dev?: boolean,
        ecosystem?: Ecosystem,
    ) {
        if (!valid(name) || !valid(version) || !valid(parent)) {
            cut.invalid++;
            cause('packages');
            return;
        }
        if ((parent === 'root' ? source.packages : indirect).length >= 1500) {
            cut.notListed++;
            if (parent === 'root') cut.directNotListed++;
            cause('packages');
            return;
        }
        (parent === 'root' ? source.packages : indirect).push({
            path,
            parent,
            name,
            version,
            advisories: catalog.get(name + '@' + version) ?? [],
            ...(dev ? { dev: true as const } : {}),
            ...(ecosystem && ecosystem !== 'npm' ? { ecosystem } : {}),
        });
    }
    function containerUnread(path: string) {
        cause('containers');
        const list = (source.containerUnread ??= []);
        if (list.length < 20 && !list.includes(path)) list.push(path);
    }
    function pinRuntime(runtime: Runtime | undefined) {
        if (!runtime) return;
        source.runtimes ??= [];
        if (
            source.runtimes.length < 20 &&
            !source.runtimes.some(
                (r) =>
                    r.name === runtime.name &&
                    r.version === runtime.version &&
                    r.path === runtime.path,
            )
        )
            source.runtimes.push(runtime);
    }
    // The repository owner's path, so its own Go modules never leave.
    const owner = repository.fullName.includes('/')
        ? repository.host + '/' + repository.fullName.split('/')[0]
        : undefined;
    function declare(
        path: string,
        kind: string,
        name: string,
        versioning?: string,
        line?: number,
    ) {
        if (!valid(kind) || !valid(name) || source.resources.length >= 300) {
            if (path.endsWith('.tf')) {
                source.terraformIncomplete = true;
                cause('terraform');
            } else cause('other');
            return;
        }
        source.resources.push({
            path,
            kind,
            name,
            versioning,
            ...(line ? { line } : {}),
        });
    }
    const uncheckedActions = new Set<string>();
    // Bound work even if a YAML alias repeats the same dependency map.
    let remaining = 10000;
    let yamlEntries = 10000;
    for (const [path, body] of files) {
        if (
            /^\.github\/dependabot\.ya?ml$/.test(path) &&
            /package-ecosystem\s*:\s*['"]?github-actions\b/.test(body)
        )
            source.githubActionsUpdates = true;
        if (WORKFLOW.test(path) || LOCAL_ACTION.test(path)) {
            const { actions, unchecked } = workflowActions(
                path,
                body,
                repository.fullName.split('/')[0],
            );
            for (const name of unchecked) uncheckedActions.add(name);
            const room = MAX_ACTION_USES - (source.actions?.length ?? 0);
            if (actions.length)
                source.actions = [
                    ...(source.actions ?? []),
                    ...actions.slice(0, room),
                ];
            for (const a of actions.slice(room))
                uncheckedActions.add(a.name.toLowerCase());
            if (uncheckedActions.size)
                source.uncheckedActions = uncheckedActions.size;
        }
        if (isAgentFile(path)) {
            source.agents ??= [];
            const entries = agentEntries(path, body);
            if (!entries) source.agentsIncomplete = true;
            for (const entry of entries ?? []) {
                if (source.agents.length >= MAX_AGENT_ENTRIES) {
                    source.agentsMore = true;
                    break;
                }
                source.agents.push(entry);
            }
            let staticRows = (source.agentRisks ?? []).filter(
                (r) => r.rule === 'workflow-static-cloud-key',
            ).length;
            const risks = agentRisks(path, body, files).filter(
                (r) =>
                    r.rule !== 'workflow-static-cloud-key' ||
                    staticRows++ < MAX_STATIC_KEY_ROWS,
            );
            if (risks.length) {
                source.agentRisks ??= [];
                source.agentRisks.push(
                    ...risks.slice(
                        0,
                        MAX_AGENT_RISKS - source.agentRisks.length,
                    ),
                );
            }
            if (!/\.ya?ml$/.test(path)) continue;
        } else if (
            DOCKERFILE.test(path) ||
            (/\.ya?ml$/.test(path) && !/(^|\/)pnpm-lock\.yaml$/.test(path))
        ) {
            const { risks, images, unparsed } = containerRisks(path, body);
            if (unparsed) containerUnread(path);
            if (DOCKERFILE.test(path) || COMPOSE_FILE.test(path))
                source.containerFiles = (source.containerFiles ?? 0) + 1;
            if (risks.length) {
                source.containerRisks ??= [];
                source.containerRisks.push(
                    ...risks.slice(0, 200 - source.containerRisks.length),
                );
            }
            // Dockerfile FROM lines are declared below, with their stages.
            for (const image of images) {
                declare(path, 'image', image.name, undefined, image.line);
                pinRuntime(imageRuntime(image.name, path, image.line));
            }
        }
        if (remaining <= 0 && /lock\.(json|yaml)$/.test(path)) {
            cause('packages');
            if (cut.lockfilesCut.length < 20) cut.lockfilesCut.push(path);
            continue;
        }
        if (RUNTIME_FILE.test(path)) {
            for (const r of runtimeOf(path, body)) pinRuntime(r);
            continue;
        }
        try {
            const ecosystem = lockfileEcosystem(path);
            if (ecosystem) {
                const lock = lockfilePackages(path, body, owner)!;
                if (path.endsWith('go.mod'))
                    for (const r of runtimeOf(path, body)) pinRuntime(r);
                // Left out on purpose (private) or unpinned: counted, not a
                // read failure, so a clean report can still be clean.
                if (lock.skipped)
                    source.uncheckedDeps =
                        (source.uncheckedDeps ?? 0) + lock.skipped;
                for (const p of lock.packages) {
                    if (--remaining <= 0) throw new BudgetCut();
                    add(
                        path,
                        p.direct ? 'root' : 'lockfile',
                        p.name,
                        p.version,
                        p.dev,
                        ecosystem,
                    );
                }
            } else if (path.endsWith('package-lock.json')) {
                const packages = JSON.parse(body).packages;
                if (!packages?.['']) throw Error();
                for (const [location, pkg] of Object.entries<any>(packages)) {
                    const importer = !location
                        .split('/')
                        .includes('node_modules');
                    const deps = {
                        ...pkg.dependencies,
                        ...pkg.optionalDependencies,
                        ...(importer && pkg.devDependencies),
                    };
                    for (const name of Object.keys(deps)) {
                        if (--remaining <= 0) throw new BudgetCut();
                        if (location.length > 512) throw Error();
                        let dir = location;
                        let entry;
                        while (true) {
                            const key =
                                (dir ? dir + '/' : '') + 'node_modules/' + name;
                            if (Object.hasOwn(packages, key)) {
                                entry = packages[key];
                                break;
                            }
                            if (!dir) break;
                            dir = dir
                                .split('/node_modules/')
                                .slice(0, -1)
                                .join('/node_modules/');
                        }
                        if (!entry) {
                            cause('packages');
                            continue;
                        }
                        const parent = !importer
                            ? (pkg.name ??
                                  location.split('node_modules/').pop()) +
                              '@' +
                              pkg.version
                            : 'root';
                        add(
                            path,
                            parent,
                            entry.name ?? name,
                            entry.version,
                            entry.dev === true,
                        );
                    }
                }
            } else if (path.endsWith('pnpm-lock.yaml')) {
                const lock = yaml.load(body) as any;
                if (!lock.importers || !lock.snapshots) throw Error();
                for (const [key, pkg] of [
                    ...Object.entries<any>(lock.importers),
                    ...Object.entries<any>(lock.snapshots),
                ]) {
                    if (--remaining <= 0) throw new BudgetCut();
                    const parent = Object.hasOwn(lock.importers, key)
                        ? 'root'
                        : key.split('(')[0];
                    for (const [name, ref] of Object.entries<any>({
                        ...pkg.dependencies,
                        ...pkg.devDependencies,
                        ...pkg.optionalDependencies,
                    })) {
                        if (--remaining <= 0) throw new BudgetCut();
                        const version = String(ref?.version ?? ref).split(
                            '(',
                        )[0];
                        if (!/^\d+\.\d+\.\d+/.test(version)) {
                            cause('packages');
                            continue;
                        }
                        // A direct devDependency; pnpm does not mark
                        // transitive ones, so they count as shipped.
                        const dev =
                            parent === 'root' &&
                            !!pkg.devDependencies?.[name] &&
                            !pkg.dependencies?.[name] &&
                            !pkg.optionalDependencies?.[name];
                        add(path, parent, name, version, dev);
                    }
                }
            } else if (path.endsWith('.tf')) {
                const [doc, error] = parseToObject(body);
                if (error || !doc) throw Error();
                source.terraformFiles = (source.terraformFiles ?? 0) + 1;
                const tfRisks = terraformRisks(path, body, doc);
                if (tfRisks.length) {
                    source.terraformRisks ??= [];
                    source.terraformRisks.push(
                        ...tfRisks.slice(0, 200 - source.terraformRisks.length),
                    );
                }
                for (const [kind, blocks] of Object.entries<any>(
                    doc.resource ?? {},
                )) {
                    for (const [label, values] of Object.entries<any>(blocks)) {
                        for (const value of values) {
                            const name = value.bucket;
                            if (
                                kind === 'google_storage_bucket' ||
                                kind === 'azurerm_storage_account'
                            ) {
                                const enabled =
                                    kind === 'google_storage_bucket'
                                        ? value.versioning?.[0]?.enabled
                                        : value.blob_properties?.[0]
                                              ?.versioning_enabled;
                                declare(
                                    path,
                                    kind,
                                    value.name,
                                    typeof enabled === 'boolean'
                                        ? enabled
                                            ? 'Enabled'
                                            : 'Disabled'
                                        : undefined,
                                );
                            } else if (kind === 'aws_s3_bucket_versioning') {
                                const ref =
                                    /^\$\{aws_s3_bucket\.([\w-]+)\.(?:id|bucket)\}$/.exec(
                                        name,
                                    );
                                const bucket = ref
                                    ? doc.resource.aws_s3_bucket?.[ref[1]]?.[0]
                                          ?.bucket
                                    : name;
                                const status =
                                    value.versioning_configuration?.[0]?.status;
                                if (
                                    !['Enabled', 'Suspended'].includes(status)
                                ) {
                                    source.terraformIncomplete = true;
                                    cause('terraform');
                                    continue;
                                }
                                declare(path, kind, bucket, status);
                            } else
                                declare(
                                    path,
                                    kind,
                                    kind === 'aws_s3_bucket' ? name : label,
                                );
                        }
                    }
                }
            } else if (/(^|\/)Dockerfile(\.|$)/.test(path)) {
                const stages = new Set<string>();
                let line = 1;
                let counted = 0;
                for (const m of body.matchAll(
                    /^[ \t]*FROM[ \t]+(?:--platform=\S+[ \t]+)?(\S+)(?:[ \t]+AS[ \t]+(\S+))?/gim,
                )) {
                    for (; counted < m.index; counted++)
                        if (body.charCodeAt(counted) === 10) line++;
                    if (!stages.has(m[1].toLowerCase())) {
                        declare(path, 'image', m[1], undefined, line);
                        pinRuntime(imageRuntime(m[1], path, line));
                    }
                    if (m[2]) stages.add(m[2].toLowerCase());
                }
            } else {
                // Bound nested lists, including cyclic or repeated YAML aliases.
                const visit = (doc: any, depth: number) => {
                    if (--yamlEntries < 0 || depth > 16) throw Error();
                    if (doc?.apiVersion === 'v1' && doc.kind === 'List') {
                        if (!Array.isArray(doc.items)) {
                            containerUnread(path);
                            return;
                        }
                        for (const item of doc.items) visit(item, depth + 1);
                    } else if (doc?.apiVersion && doc.kind)
                        declare(path, doc.kind, doc.metadata?.name);
                    else if (depth) containerUnread(path);
                    else if (path.endsWith('Chart.yaml'))
                        declare(path, 'Helm', doc?.name);
                };
                for (const doc of yaml.loadAll(body)) visit(doc, 0);
            }
        } catch (error) {
            if (path.endsWith('.tf')) {
                source.terraformIncomplete = true;
                cause('terraform');
            } else if (
                lockfileEcosystem(path) ||
                /(^|\/)(package-lock\.json|pnpm-lock\.yaml)$/.test(path)
            ) {
                cause('packages');
                if (
                    error instanceof BudgetCut &&
                    cut.lockfilesCut.length < 20 &&
                    !cut.lockfilesCut.includes(path)
                )
                    cut.lockfilesCut.push(path);
            } else if (/\.ya?ml$/.test(path) || DOCKERFILE.test(path))
                containerUnread(path);
            else cause('other');
        }
    }
    // Direct packages never give way to transitive ones: the transitive list
    // fills what the direct list left.
    const room = Math.max(0, 1500 - source.packages.length);
    if (indirect.length > room) {
        cut.notListed += indirect.length - room;
        cause('packages');
    }
    source.packages.push(...indirect.slice(0, room));
    cut.listed = source.packages.length;
    if (cut.notListed || cut.invalid || cut.lockfilesCut.length)
        source.packagesCut = cut;
    if (Object.keys(causes).length) source.partialCauses = causes;
    return source;
}

/**
 * The storage names a connection without a list reads: what the repository
 * declares with literal, valid names, versioned declarations first, up to 20.
 */
export function declaredStorage(
    sources: Source[],
    kinds: readonly string[],
    valid: RegExp,
    limit = 20,
) {
    const versioned = new Set<string>();
    const other = new Set<string>();
    for (const source of sources)
        for (const r of source.resources)
            if (kinds.includes(r.kind) && valid.test(r.name))
                (r.versioning ? versioned : other).add(r.name);
    return [...new Set([...versioned, ...other])].slice(0, limit);
}

export function compareBuckets(
    sources: Source[],
    observations: Map<string, string>,
    kind?: string,
): ApplicationReport['buckets'] {
    const declarations = new Map<string, Set<string>>();
    const incomplete = sources.some((s) => s.terraformIncomplete);
    for (const source of sources)
        for (const resource of source.resources) {
            if (!resource.versioning || (kind && resource.kind !== kind))
                continue;
            const values = declarations.get(resource.name) ?? new Set<string>();
            values.add(resource.versioning);
            declarations.set(resource.name, values);
        }
    return [...observations].map(([name, observed]) => {
        const expected = declarations.get(name);
        return {
            name,
            observed,
            status:
                observed === 'unknown' || expected?.size !== 1 || incomplete
                    ? 'unknown'
                    : expected.has(observed)
                      ? 'match'
                      : 'drift',
        };
    });
}
