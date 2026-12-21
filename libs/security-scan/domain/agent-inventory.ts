import { createHash } from 'node:crypto';
import * as yaml from 'js-yaml';
import {
    AGENT_ACTION,
    AGENT_RUN,
    INSTRUCTIONS,
    LOCAL_ACTION,
    MARKETPLACE,
    MCP,
    agentClassOf,
    named,
    RUNNERS,
    SETTINGS,
    SKILL,
    SKILLS_LOCK,
    skillGrants,
    WORKFLOW,
    type AgentClass,
} from './agent-surface';

/**
 * What AI agents a repository declares: instruction files, skills, commands,
 * subagents, MCP servers, agent settings and the CI jobs that start an agent.
 * Read from the files as data, never run. Every value was written by whoever
 * can push, so an entry keeps only names that pass `named`, the origin of a
 * URL, the NAMES of variables and headers (never their values), counts, and
 * a digest of a text file to tell that it changed.
 */
export type AgentKind =
    | 'instructions'
    | 'skill'
    | 'command'
    | 'subagent'
    | 'mcp'
    | 'settings'
    | 'workflow';

export type AgentEntry = {
    kind: AgentKind;
    path: string;
    /** Skill folder, command, subagent or MCP server name. */
    name?: string;
    /** First 16 hex characters of the file's SHA-256: instruction-like files. */
    digest?: string;
    mcp?: {
        command?: string;
        package?: string;
        version?: string;
        /** scheme://host:port only: a path or query can carry a token. */
        url?: string;
        env?: string[];
        headers?: string[];
    };
    settings?: { hooks: string[]; allow: number; bypass?: true };
    /** What a skill or command may do without asking (skillGrants). */
    grants?: string[];
    /** Jobs that hand text to an agent. */
    workflow?: { jobs: string[] };
};

/** What changed in one entry, as the values above: never file text. */
/**
 * Agent files of one class that were found and not read, with the cause.
 * `count`: past the file cap; `bytes`: past the size budget; `size`: one file
 * over the per-file limit; `failed`: the read or the path did not work;
 * `denied`: a credential file, never opened.
 */
export type AgentUnread = {
    class: AgentClass;
    /** Repo-relative, in the read order (shallowest first); at most 50. */
    paths: string[];
    /** More paths of this class and cause than the 50 listed. */
    more?: number;
    reason: 'count' | 'bytes' | 'size' | 'failed' | 'denied';
};

export type AgentChangeDetail = {
    field: string;
    before?: string;
    after?: string;
};

export type AgentChange = {
    /**
     * `detected`: the earlier scan could not read this kind of file, so this
     * is a first sight, not a change in the repository.
     */
    change: 'added' | 'removed' | 'changed' | 'detected';
    kind: AgentKind;
    path: string;
    name?: string;
    details?: AgentChangeDetail[];
};

// One entry per instruction file: the 400 files the read allows fit.
export const MAX_AGENT_ENTRIES = 600;
/** Risks kept per source: instruction files are read in full, so more rows fit. */
export const MAX_AGENT_RISKS = 200;
export const MAX_AGENT_CHANGES = 100;
/** First sights are listed after the real changes, so they never push one out. */
export const MAX_AGENT_DETECTED = 200;
const MAX_NAMES = 30;

/**
 * Which scanner read a scan's agent files. Scans stored without the number
 * are version 1. Raise it, and add what the new version began to read to
 * AGENT_CLASS_INTRODUCED, whenever the patterns in agent-surface.ts or the
 * read plan in application-context.ts change: a spec compares the patterns
 * with a stored hash and fails until both move together.
 */
export const AGENT_SCANNER_VERSION = 3;

/** The skill rule before version 2: only inside a dot directory. */
const SKILL_V1 =
    /(^|\/)\.(claude|agents|codex|cursor|gemini|opencode)\/(skills\/[^/]+\/SKILL\.md|commands\/[^/]+\.md|agents\/[^/]+\.md)$/;

export type AgentReadContext = {
    /** The scanner version of the earlier scan; absent reads as 1. */
    earlierVersion: number;
    /** Classes the earlier scan found more files of than it read. */
    earlierCapped?: readonly AgentClass[];
    /** Files found and read per class by the earlier scan; absent when it recorded none. */
    earlierCoverage?: Partial<
        Record<AgentClass, { found: number; read: number }>
    >;
    /** The earlier scan's list was cut or a file did not parse: what is absent is unknown. */
    earlierIncomplete?: boolean;
};

/** What each scanner version began to read. */
export const AGENT_CLASS_INTRODUCED: {
    version: number;
    what: string;
    test: (path: string, ctx: AgentReadContext) => boolean;
}[] = [
    {
        version: 2,
        what: 'skills, commands and subagents outside dot directories and in plugins',
        test: (path) => SKILL.test(path) && !SKILL_V1.test(path),
    },
    {
        version: 2,
        // Version 1 read the 20 shallowest instruction files; version 2
        // reads 400. A file the earlier scan left out may be old.
        what: 'instruction files beyond the first 20',
        test: (path, ctx) =>
            INSTRUCTIONS.test(path) &&
            !!ctx.earlierCapped?.includes('instructions'),
    },
    {
        version: 3,
        what: 'local actions and reusable workflows',
        test: (path) => LOCAL_ACTION.test(path),
    },
];

/** Digest of the patterns that decide which files are agent files. */
export const agentPatternHash = () =>
    createHash('sha256')
        .update(
            [
                MCP,
                SETTINGS,
                INSTRUCTIONS,
                WORKFLOW,
                LOCAL_ACTION,
                MARKETPLACE,
                SKILLS_LOCK,
                SKILL,
            ]
                .map((r) => r.source)
                .join('\n'),
        )
        .digest('hex')
        .slice(0, 16);

const introducedAfter = (path: string, ctx?: AgentReadContext) =>
    !!ctx &&
    AGENT_CLASS_INTRODUCED.some(
        (rule) => rule.version > ctx.earlierVersion && rule.test(path, ctx),
    );

/**
 * Whether an entry missing from the earlier list is a real addition: the
 * earlier scan must have read the entry's whole class, with a scanner that
 * already knew it, and kept its whole list. Otherwise the file may have been
 * there all along and is only now read.
 */
const earlierReadIt = (path: string, ctx: AgentReadContext) => {
    const cls = agentClassOf(path);
    const cov = cls && ctx.earlierCoverage?.[cls];
    return (
        !!cov &&
        cov.found === cov.read &&
        !ctx.earlierIncomplete &&
        !introducedAfter(path, ctx)
    );
};

const digest = (body: string) =>
    createHash('sha256').update(body).digest('hex').slice(0, 16);

const names = (values: unknown): string[] | undefined => {
    if (!values || typeof values !== 'object' || Array.isArray(values))
        return undefined;
    const keys = Object.keys(values)
        .map(named)
        .filter((k): k is string => !!k)
        .sort()
        .slice(0, MAX_NAMES);
    return keys.length ? keys : undefined;
};

function origin(url: unknown): string | undefined {
    if (typeof url !== 'string') return undefined;
    try {
        const u = new URL(url);
        return /^(https?|wss?):$/.test(u.protocol)
            ? named(u.origin)
            : undefined;
    } catch {
        return undefined;
    }
}

/** The package an npx-like runner starts, split from its version. */
function runnerPackage(
    command: string,
    args: string[],
): { package?: string; version?: string } {
    let rest = args;
    if (/^(pnpm|yarn)$/.test(command) && args[0] === 'dlx')
        rest = args.slice(1);
    else if (!RUNNERS.test(command)) return {};
    const spec = rest.find((a) => !a.startsWith('-'));
    if (!spec) return {};
    if (spec.includes('==')) {
        const [pkg, version] = spec.split('==');
        return { package: named(pkg), version: named(version) };
    }
    const at = spec.lastIndexOf('@');
    return at > 0
        ? {
              package: named(spec.slice(0, at)),
              version: named(spec.slice(at + 1)),
          }
        : { package: named(spec) };
}

function mcpEntries(path: string, body: string): AgentEntry[] {
    const doc = JSON.parse(body);
    const servers = doc?.mcpServers ?? doc?.servers;
    if (!servers || typeof servers !== 'object') return [];
    return Object.entries<any>(servers)
        .slice(0, 50)
        .map(([name, server]) => {
            const args: string[] = Array.isArray(server?.args)
                ? server.args.filter((a: unknown) => typeof a === 'string')
                : [];
            const command =
                typeof server?.command === 'string' ? server.command : '';
            const mcp: NonNullable<AgentEntry['mcp']> = {
                command: named(command),
                ...runnerPackage(command, args),
                url: origin(server?.url),
                env: names(server?.env),
                headers: names(server?.headers),
            };
            for (const k of Object.keys(mcp) as (keyof typeof mcp)[])
                if (mcp[k] === undefined) delete mcp[k];
            return { kind: 'mcp' as const, path, name: named(name), mcp };
        });
}

function settingsEntry(path: string, body: string): AgentEntry {
    const doc = JSON.parse(body);
    const hooks = names(doc?.hooks) ?? [];
    const allow = Array.isArray(doc?.permissions?.allow)
        ? doc.permissions.allow.filter((a: unknown) => typeof a === 'string')
              .length
        : 0;
    return {
        kind: 'settings',
        path,
        settings: {
            hooks,
            allow,
            ...(doc?.permissions?.defaultMode === 'bypassPermissions' && {
                bypass: true as const,
            }),
        },
    };
}

function workflowEntry(path: string, body: string): AgentEntry | undefined {
    const doc = yaml.load(body, { json: true }) as any;
    if (!doc?.jobs || typeof doc.jobs !== 'object') return undefined;
    const jobs = Object.entries<any>(doc.jobs)
        .slice(0, 50)
        .filter(([, job]) =>
            (Array.isArray(job?.steps) ? job.steps : []).some(
                (s: any) =>
                    (typeof s?.uses === 'string' &&
                        AGENT_ACTION.test(s.uses)) ||
                    (typeof s?.run === 'string' && AGENT_RUN.test(s.run)),
            ),
        )
        .map(([id]) => named(id))
        .filter((id): id is string => !!id)
        .sort();
    return jobs.length
        ? { kind: 'workflow', path, workflow: { jobs } }
        : undefined;
}

function skillEntry(path: string, body: string): AgentEntry {
    const grants = skillGrants(body);
    const skill = /(?:^|\/)skills\/([^/]+)\/SKILL\.md$/.exec(path);
    const other = /(?:^|\/)(commands|agents)\/([^/]+)\.md$/.exec(path);
    return {
        kind: skill
            ? 'skill'
            : other?.[1] === 'agents'
              ? 'subagent'
              : 'command',
        path,
        name: named(skill ? skill[1] : other?.[2]),
        digest: digest(body),
        // Always set, empty included: an entry without it was recorded
        // before grants were read, and is not compared on them.
        grants,
    };
}

/** The agents one file declares; null when it does not parse. */
export function agentEntries(path: string, body: string): AgentEntry[] | null {
    try {
        if (MCP.test(path)) return mcpEntries(path, body);
        if (SETTINGS.test(path)) return [settingsEntry(path, body)];
        if (INSTRUCTIONS.test(path))
            return [{ kind: 'instructions', path, digest: digest(body) }];
        if (SKILL.test(path)) return [skillEntry(path, body)];
        if (WORKFLOW.test(path)) {
            const entry = workflowEntry(path, body);
            return entry ? [entry] : [];
        }
    } catch {
        // Unknown, not empty: its agents must not read as removed.
        return null;
    }
    return [];
}

const keyOf = (e: AgentEntry) =>
    `${e.kind}\u0000${e.path}\u0000${e.name ?? ''}`;

const show = (v: unknown): string | undefined =>
    v === undefined ? undefined : Array.isArray(v) ? v.join(', ') : String(v);

/** The fields of an entry that a change is reported on, as text. */
function fields(e: AgentEntry): Record<string, string | undefined> {
    return {
        content: e.digest,
        command: e.mcp?.command,
        package: e.mcp?.package,
        version: e.mcp?.version,
        url: e.mcp?.url,
        env: show(e.mcp?.env),
        headers: show(e.mcp?.headers),
        hooks: show(e.settings?.hooks),
        allow: show(e.settings?.allow),
        bypass: show(e.settings?.bypass),
        jobs: show(e.workflow?.jobs),
        grants:
            e.grants === undefined
                ? undefined
                : e.grants.length
                  ? e.grants.join(', ')
                  : 'nothing',
    };
}

/**
 * What differs between the agents an earlier scan of the same repository
 * recorded and the ones this scan read: added, removed, or changed with the
 * fields that changed. A content change says only that it changed.
 */
export function agentChanges(
    before: AgentEntry[],
    after: AgentEntry[],
    /** Either list missed files: what is absent is unknown, not removed. */
    incomplete = false,
    ctx?: AgentReadContext,
): AgentChange[] {
    const previous = new Map(before.map((e) => [keyOf(e), e]));
    const changes: AgentChange[] = [];
    const at = (e: AgentEntry) => ({
        kind: e.kind,
        path: e.path,
        ...(e.name && { name: e.name }),
    });
    for (const entry of after) {
        const old = previous.get(keyOf(entry));
        previous.delete(keyOf(entry));
        if (!old) {
            changes.push({
                // Without a context nothing is known of the earlier scan.
                change:
                    !ctx || earlierReadIt(entry.path, ctx)
                        ? 'added'
                        : 'detected',
                ...at(entry),
            });
            continue;
        }
        const was = fields(old);
        const now = fields(entry);
        const details = Object.keys(now)
            // Grants an earlier scan did not read are unknown, not none.
            .filter(
                (f) =>
                    was[f] !== now[f] &&
                    !(f === 'grants' && was[f] === undefined),
            )
            .map((field) =>
                field === 'content'
                    ? { field }
                    : {
                          field,
                          ...(was[field] !== undefined && {
                              before: was[field],
                          }),
                          ...(now[field] !== undefined && {
                              after: now[field],
                          }),
                      },
            );
        if (details.length)
            changes.push({ change: 'changed', ...at(entry), details });
    }
    if (!incomplete)
        for (const entry of previous.values())
            changes.push({ change: 'removed', ...at(entry) });
    return [
        ...changes
            .filter((c) => c.change !== 'detected')
            .slice(0, MAX_AGENT_CHANGES),
        ...changes
            .filter((c) => c.change === 'detected')
            .slice(0, MAX_AGENT_DETECTED),
    ];
}
