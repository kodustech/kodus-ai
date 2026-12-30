import * as yaml from 'js-yaml';
import { isDevPlace } from './dev-place';
import { firstCredential } from './credential-shapes';
import { instructionDirectiveRisks } from './agent-directive';
import {
    lookalikeRisk,
    lookalikeRisksIn,
    packagesIn,
    skillLookalikeRisks,
} from './mcp-lookalike';

/**
 * What a repository tells the AI agents that run on it: which tools they
 * load, which commands they may run, what they read as instructions, and
 * which CI jobs start them. Read as text and parsed as data, never run.
 * Every value here was written by whoever can push to the repository, so a
 * risk carries only our own wording, a path, a line and names that pass
 * `named`, never text copied from the file.
 */
export type AgentRule =
    | 'workflow-untrusted-input'
    | 'workflow-untrusted-checkout'
    | 'workflow-script-injection'
    | 'workflow-unpinned-action'
    | 'workflow-default-permissions'
    | 'workflow-static-cloud-key'
    | 'hook-remote-script'
    | 'agent-unrestricted-shell'
    | 'mcp-unpinned'
    | 'mcp-plain-http'
    | 'mcp-literal-secret'
    | 'agent-file-secret'
    | 'skill-remote-script'
    | 'hidden-instructions'
    | 'agent-self-edit'
    | 'agent-destructive-allowed'
    | 'agent-exfiltration-path'
    | 'agent-metadata-address'
    | 'mcp-shell-command'
    | 'agent-install-allowed'
    | 'remote-instructions'
    | 'skill-source-unpinned'
    | 'agent-instruction-directive'
    | 'mcp-lookalike-package';

export type IdTokenJob = {
    job: string;
    needed: boolean;
    tracedAll?: boolean;
    untraced?: string[];
};

export type AgentRisk = {
    rule: AgentRule;
    severity: 'critical' | 'high' | 'medium' | 'low';
    path: string;
    line?: number;
    /** A job, server or package name, only when it passes `named`. */
    name?: string;
    /** Facts the fix depends on, in our words (e.g. the triggers). */
    facts?: string[];
    /**
     * workflow-unpinned-action only: every unpinned use, one row per place
     * (at most 100 per file). `action` passes `named`, `ref` is the tag or
     * branch text after the @, `line` is where that use is written.
     */
    uses?: { action: string; ref: string; line: number; job?: string }[];
    /** workflow-unpinned-action only: what the workflow can reach. */
    reach?: { release?: true; idToken?: true; secrets?: true };
    /**
     * workflow-unpinned-action only: jobs that can write an identity token.
     * `needed` is false when no step read is a known consumer of it.
     * `tracedAll` is true only when every step and every local action or
     * reusable workflow the job calls was read and none could hold a sign-in
     * Kodus cannot see. A job stored without `tracedAll` reads as not traced.
     * `untraced` names what was not read (at most 5).
     */
    idTokenJobs?: IdTokenJob[];
    /**
     * workflow-static-cloud-key only: which cloud, the name of the key the
     * job passes (never its value), the deploy jobs that pass it (at most
     * 5), and a workflow of the same repository that already signs in to
     * that cloud without a stored key.
     */
    provider?: CloudProvider;
    keyName?: string;
    jobs?: string[];
    keylessExample?: { path: string; line?: number };
};

export type CloudProvider = 'aws' | 'gcp' | 'azure';

export const MCP =
    /(^|\/)(\.mcp\.json|\.cursor\/mcp\.json|\.vscode\/mcp\.json)$/;
export const SETTINGS = /(^|\/)\.claude\/settings(\.local)?\.json$/;
export const INSTRUCTIONS =
    /(^|\/)(CLAUDE\.md|AGENTS\.md|GEMINI\.md|\.cursorrules|\.windsurfrules|\.github\/copilot-instructions\.md|\.github\/instructions\/[^/]+\.md|\.cursor\/rules\/[^/]+\.mdc?)$/;
export const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
// A composite action kept in the repository: read to trace what a job's
// `uses: ./.github/actions/...` step does.
export const LOCAL_ACTION = /^\.github\/actions\/(?:[^/]+\/)+action\.ya?ml$/;
// Where agent skills and plugins come from: a plugin marketplace's catalog,
// and the lock file of the skills installer (vercel-labs/skills).
export const MARKETPLACE = /(^|\/)\.claude-plugin\/marketplace\.json$/;
export const SKILLS_LOCK = /(^|\/)skills-lock\.json$/;
// Skills, commands and subagents: instructions an agent follows, often with
// tools, loaded by name. Only the markdown; scripts a skill ships are code.
// A skill folder counts wherever it sits (a CLI that ships its skills, a
// plugin's own), not only under a dot directory.
export const SKILL =
    /(^|\/)(\.(claude|agents|codex|cursor|gemini|opencode)\/(commands|agents)\/[^/]+\.md|(\.(claude|agents|codex|cursor|gemini|opencode)\/|plugins\/[^/]+\/)?(skills\/[^/]+\/SKILL\.md)|plugins\/[^/]+\/(commands|agents)\/[^/]+\.md)$/;

export const isAgentFile = (path: string) =>
    MCP.test(path) ||
    SETTINGS.test(path) ||
    INSTRUCTIONS.test(path) ||
    SKILL.test(path) ||
    WORKFLOW.test(path) ||
    LOCAL_ACTION.test(path) ||
    MARKETPLACE.test(path) ||
    SKILLS_LOCK.test(path);

/** What an agent file is, for the read plan and the coverage counts. */
export type AgentClass =
    'workflows' | 'skills' | 'mcp' | 'settings' | 'instructions' | 'catalogs';

export function agentClassOf(path: string): AgentClass | undefined {
    if (WORKFLOW.test(path) || LOCAL_ACTION.test(path)) return 'workflows';
    if (MCP.test(path)) return 'mcp';
    if (SETTINGS.test(path)) return 'settings';
    if (MARKETPLACE.test(path) || SKILLS_LOCK.test(path)) return 'catalogs';
    if (SKILL.test(path)) return 'skills';
    if (INSTRUCTIONS.test(path)) return 'instructions';
    return undefined;
}

export const named = (s: unknown): string | undefined =>
    typeof s === 'string' && /^[\w@./:+-]{1,100}$/.test(s) ? s : undefined;

/** The 1-based line of the first match, so the fix names where to look. */
function lineOf(body: string, needle: RegExp): number | undefined {
    const m = needle.exec(body);
    return m ? body.slice(0, m.index).split('\n').length : undefined;
}
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Cloud instance metadata: whoever reaches it from the agent gets the machine's credentials. */
const METADATA =
    /169\.254\.169\.254|fd00:ec2::254|metadata\.google\.internal|169\.254\.170\.2/;

/** The files read of one repository, by path: local actions are looked up in it. */
export type ReadFiles = ReadonlyMap<string, string>;

export function agentRisks(
    path: string,
    body: string,
    files?: ReadFiles,
): AgentRisk[] {
    const risks = agentRisksOf(path, body, files);
    if ((MCP.test(path) || SETTINGS.test(path)) && METADATA.test(body))
        risks.push({
            rule: 'agent-metadata-address',
            severity: 'high',
            path,
            line: lineOf(body, METADATA),
        });
    return risks;
}

function agentRisksOf(
    path: string,
    body: string,
    files?: ReadFiles,
): AgentRisk[] {
    try {
        if (WORKFLOW.test(path)) return workflowRisks(path, body, files);
        if (MCP.test(path)) return mcpRisks(path, body);
        if (SETTINGS.test(path)) return settingsRisks(path, body);
        if (INSTRUCTIONS.test(path))
            return [
                ...instructionRisks(path, body),
                ...credentialRisks(path, body),
                ...remoteInstructionRisks(path, body),
                ...instructionDirectiveRisks(path, body),
            ];
        if (SKILL.test(path)) return skillRisks(path, body);
        if (MARKETPLACE.test(path)) return marketplaceRisks(path, body);
        if (SKILLS_LOCK.test(path)) return skillsLockRisks(path, body);
    } catch {
        // A file that does not parse tells nothing; the inventory marks it.
    }
    return [];
}

// Events whose payload anyone who can open an issue, comment or fork writes.
const UNTRUSTED = new Set([
    'issue_comment',
    'issues',
    'pull_request_target',
    'pull_request_review',
    'pull_request_review_comment',
    'discussion',
    'discussion_comment',
]);
// Actions that hand the event's text to a model with tools.
export const AGENT_ACTION =
    /^(anthropics\/claude-code(-base)?-action|google-github-actions\/run-gemini-cli|openai\/codex-action)@/i;
export const AGENT_RUN =
    /\b(claude\s+(-p|--print)|codex\s+exec|gemini\s+(-p|--prompt)|@anthropic-ai\/claude-code)\b/;

function triggers(doc: any): string[] {
    const on = doc?.on ?? doc?.[true as any];
    if (typeof on === 'string') return [on];
    if (Array.isArray(on)) return on.filter((t) => typeof t === 'string');
    return on && typeof on === 'object' ? Object.keys(on) : [];
}

function writes(permissions: unknown): boolean | undefined {
    if (permissions === undefined) return undefined;
    if (permissions === 'write-all') return true;
    if (permissions && typeof permissions === 'object')
        return Object.values(permissions).some((v) => v === 'write');
    return false;
}

// Event fields whose text the person who opened the issue, comment, pull
// request, branch or commit chose. Inside `${{ }}` in a run script they are
// pasted into the shell before it runs.
const ATTACKER_FIELD =
    /github\.event\.(?:issue|pull_request|discussion)\.(?:title|body)\b|github\.event\.(?:comment|review|review_comment)\.body\b|github\.event\.pull_request\.head\.(?:ref|label)\b|github\.head_ref\b|github\.event\.(?:workflow_run\.)?head_commit\.(?:message|author\.(?:name|email))\b|github\.event\.commits\b[^}]*?\.(?:message|author)|github\.event\.workflow_run\.head_branch\b|github\.event\.pages\b[^}]*?\.page_name\b|toJSON\(\s*github\.event\s*\)/;
const FIELD_WORDS: [RegExp, string][] = [
    [/\.(?:title|body)\b/, 'issue, pull request or comment text'],
    [/head\.(?:ref|label)|head_ref|head_branch/, 'branch name'],
    [/message|author|commits/, 'commit message or author'],
    [/page_name/, 'wiki page name'],
    [/toJSON/, 'the whole event payload'],
];
const EXPRESSION = /\$\{\{([^}]*)\}\}/g;
// Events that run with the base repository's secrets and a token that can
// write, while what they act on comes from a fork.
const PRIVILEGED = new Set(['pull_request_target', 'workflow_run']);
// A checkout of the code the pull request or the triggering run brings.
const HEAD_REF =
    /github\.event\.pull_request\.head\.(?:sha|ref)|github\.head_ref|github\.event\.workflow_run\.head_(?:sha|branch)|refs\/pull\//;
const HEAD_REPO =
    /github\.event\.pull_request\.head\.repo|github\.event\.workflow_run\.head_repository/;

/** What a script pastes from text someone else wrote, in our words. */
function pastedFields(
    script: string,
): { field: string; words: string } | undefined {
    for (const [, inner] of script.matchAll(EXPRESSION)) {
        const m = ATTACKER_FIELD.exec(inner);
        if (m)
            return {
                field: m[0],
                words:
                    FIELD_WORDS.find(([re]) => re.test(m[0]))?.[1] ??
                    'text someone else wrote',
            };
    }
    return undefined;
}

// Events that never carry an issue, pull request, comment or commit someone
// else wrote: a field pasted under them only is empty.
const OWN_EVENTS = new Set([
    'workflow_dispatch',
    'schedule',
    'repository_dispatch',
    'release',
    'create',
    'delete',
    'deployment',
    'deployment_status',
    'registry_package',
    'page_build',
]);
/** Some trigger can fill the field; unknown triggers count as able to. */
function carried(field: string, on: string[]): boolean {
    if (!on.length) return true;
    const live = on.filter((t) => !OWN_EVENTS.has(t));
    if (!live.length) return false;
    // Commit messages and authors come with pushes and runs that follow them.
    if (/head_commit|commits/.test(field)) return true;
    // Push events carry no pull request or issue text.
    return live.some((t) => t !== 'push');
}

function tokenFact(write: boolean | undefined) {
    return write === undefined
        ? 'token permissions not set (repository default)'
        : write
          ? 'token can write'
          : 'token is read-only';
}

/**
 * CI risks on any job, agent or not: a privileged workflow that runs the
 * code a fork brings, and a script that pastes text someone else chose.
 */
function ciRisks(
    path: string,
    body: string,
    doc: any,
    on: string[],
): AgentRisk[] {
    const risks: AgentRisk[] = [];
    // workflow_run also follows deploys after CI on a branch: only flagged
    // when the file shows the triggering run can come from a pull request.
    const privileged = on.filter(
        (t) =>
            t === 'pull_request_target' ||
            (t === 'workflow_run' && /\bpull_request/.test(body)),
    );
    const secrets = /\$\{\{\s*secrets\./.test(body);
    for (const [id, job] of Object.entries<any>(doc.jobs).slice(0, 50)) {
        const steps: any[] = Array.isArray(job?.steps)
            ? job.steps.slice(0, 100)
            : [];
        const write = writes(job?.permissions ?? doc.permissions);
        if (privileged.length) {
            const at = steps.findIndex(
                (s) =>
                    typeof s?.uses === 'string' &&
                    /^actions\/checkout@/i.test(s.uses) &&
                    (HEAD_REF.test(String(s.with?.ref ?? '')) ||
                        HEAD_REPO.test(String(s.with?.repository ?? ''))),
            );
            // The checkout alone reads files; a script after it, or an
            // action from the checkout itself, runs them.
            if (
                at >= 0 &&
                steps
                    .slice(at + 1)
                    .some(
                        (s) =>
                            typeof s?.run === 'string' ||
                            (typeof s?.uses === 'string' &&
                                s.uses.startsWith('./')),
                    )
            ) {
                const ref = String(
                    steps[at].with?.ref ?? steps[at].with?.repository,
                );
                const field = HEAD_REF.exec(ref) ?? HEAD_REPO.exec(ref);
                risks.push({
                    rule: 'workflow-untrusted-checkout',
                    severity: 'high',
                    path,
                    line:
                        (field && lineOf(body, new RegExp(escape(field[0])))) ??
                        lineOf(
                            body,
                            new RegExp('^\\s*' + escape(id) + ':', 'm'),
                        ),
                    name: named(id),
                    facts: [
                        'runs on ' + privileged.join(', '),
                        "checks out the pull request's code, then runs steps",
                        secrets
                            ? 'secrets in the workflow'
                            : 'no secrets in the workflow',
                        tokenFact(write),
                    ],
                });
            }
        }
        for (const step of steps) {
            const script =
                typeof step?.run === 'string'
                    ? step.run
                    : typeof step?.uses === 'string' &&
                        /^actions\/github-script@/i.test(step.uses) &&
                        typeof step.with?.script === 'string'
                      ? step.with.script
                      : undefined;
            const pasted = script && pastedFields(script);
            if (!pasted || !carried(pasted.field, on)) continue;
            const exposed = on.some(
                (t) => UNTRUSTED.has(t) || PRIVILEGED.has(t),
            );
            risks.push({
                rule: 'workflow-script-injection',
                // From a fork on pull_request the token reads only and
                // secrets stay out: the runner is still the attacker's.
                severity: exposed ? 'high' : 'medium',
                path,
                line: lineOf(body, new RegExp(escape(pasted.field))),
                name: named(id),
                facts: [
                    'pastes the ' + pasted.words + ' into a script',
                    'runs on ' + (on.join(', ') || 'unknown events'),
                    tokenFact(write),
                ],
            });
            break;
        }
    }
    return risks;
}

const COMMIT_SHA = /^[0-9a-f]{40}$/i;
const VERSION_TAG = /^v?\d+(\.\d+){0,2}([-+][\w.]+)?$/;

/** The workflow or the job can write an identity token (OIDC). */
const writesIdToken = (permissions: unknown) =>
    !!permissions &&
    typeof permissions === 'object' &&
    (permissions as Record<string, unknown>)['id-token'] === 'write';

/** A workflow or job named for shipping. `cd` only as a word of its own. */
const RELEASE_NAME =
    /(^|[^a-z0-9])(release|publish|deploy|prod|production|cd)([^a-z0-9]|$)/i;
/** A tag or branch kept as written only when it is a plain ref name. */
const SAFE_REF = /^[\w.\/+-]{1,100}$/;
const RELEASE_ACTIONS = [
    'docker/build-push-action',
    'pypa/gh-action-pypi-publish',
    'aws-actions/configure-aws-credentials',
    'google-github-actions/auth',
    'azure/login',
    'softprops/action-gh-release',
    'changesets/action',
];
const RELEASE_RUN =
    /npm\s+publish|docker\s+push|terraform\s+apply|kubectl\s+apply|helm\s+upgrade/;
const OIDC_RUN = /ACTIONS_ID_TOKEN_REQUEST|--provenance/;
const OIDC_ACTIONS = [
    'google-github-actions/auth',
    'azure/login',
    'actions/attest-build-provenance',
    'pypa/gh-action-pypi-publish',
];

/** What a step's action says about shipping and about identity tokens. */
function useKind(
    u: unknown,
    owner: any,
): { release: boolean; consumer: boolean } {
    if (typeof u !== 'string') return { release: false, consumer: false };
    const at = u.trim().lastIndexOf('@');
    const target = (at < 0 ? u.trim() : u.trim().slice(0, at)).toLowerCase();
    const aws =
        target === 'aws-actions/configure-aws-credentials' &&
        !!owner?.with &&
        typeof owner.with === 'object' &&
        'role-to-assume' in owner.with;
    return {
        release: RELEASE_ACTIONS.includes(target),
        consumer:
            aws ||
            OIDC_ACTIONS.includes(target) ||
            target.startsWith('sigstore/') ||
            target.startsWith('slsa-framework/'),
    };
}

/**
 * Actions kept by GitHub or the tool's own vendor that set up a toolchain,
 * restore a cache or move files. None of them signs in anywhere. Any other
 * action is a closed box: it can ask for an identity token on its own, so a
 * job that calls one is not traced.
 */
const NO_TOKEN_ACTIONS = [
    'actions/checkout',
    'actions/cache',
    'actions/upload-artifact',
    'actions/download-artifact',
    'actions/setup-node',
    'actions/setup-python',
    'actions/setup-go',
    'actions/setup-java',
    'actions/setup-dotnet',
    'pnpm/action-setup',
    'docker/setup-buildx-action',
    'docker/setup-qemu-action',
];
/**
 * Commands that are plainly local: they read, move or print files, install
 * packages, or run a compiler or test runner by name. Anything else in a run
 * step is not seen through: a package script, a publish or a deploy command
 * can sign in with the identity token on its own.
 */
const RUN_LOCAL =
    /^(?:(?:echo|printf|cd|ls|cat|pwd|mkdir|cp|mv|rm|touch|test|true|false|export|set|unset|exit|sleep|tar|unzip|zip|grep|sed|awk|jq|tee|wc|sort|head|tail|date|chmod|which|fi|done|esac)\b|[A-Za-z_][A-Za-z0-9_]*=|git\s+(?:status|diff|log|fetch|config|rev-parse|describe|checkout|branch|show|ls-files|submodule|remote)\b|(?:npm|pnpm|yarn|bun)\s+(?:ci|install|i|add|test|lint|build|typecheck|format|audit)\b|(?:pip3?|poetry|uv|bundle|go|cargo|dotnet|mvn|gradle)\s+(?:install|sync|build|test|check|fmt|clippy|vet|lint|restore|compile|verify)\b|(?:tsc|eslint|oxlint|prettier|jest|vitest|pytest|ruff|mypy)\b)/;

const MAX_TRACE_DEPTH = 3;
const MAX_UNTRACED = 5;

type Trace = { needed: boolean; untraced: Set<string> };

/** The files a local reference can mean: an action folder or a workflow file. */
function localCandidates(ref: string): string[] | undefined {
    const p = ref.replace(/^\.\//, '').replace(/\/+$/, '');
    if (!p || p.includes('..') || !/^[\w.\/-]+$/.test(p)) return undefined;
    return /\.ya?ml$/.test(p) ? [p] : [p + '/action.yml', p + '/action.yaml'];
}

/**
 * The command a segment runs: shell keywords, grouping and VAR=value in
 * front are stripped, so "CI=1 pnpm release" or "then cargo publish" is
 * read as the command it runs. `source` and `.` run a script: never local.
 */
const SHELL_LEAD =
    /^(?:(?:if|then|else|elif|do|while|until|time|!)(?:\s+|$)|[({]\s*|[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s*)/;
function lead(segment: string): string {
    let x = segment.trim();
    for (let i = 0; i < 10; i++) {
        const m = SHELL_LEAD.exec(x);
        if (!m || !m[0]) break;
        x = x.slice(m[0].length).trim();
    }
    return x.replace(/^[)}]+$/, '');
}

/** A run step with a command Kodus cannot see through, in a short label. */
function runUntraced(run: string): string | undefined {
    const segments = run
        .split(/\r?\n|&&|\|\||;|\|/)
        .map(lead)
        .filter((x) => x && !x.startsWith('#'));
    // A step that asks for the token itself is read as the consumer.
    const bad = segments.find(
        (x) => !OIDC_RUN.test(x) && (!RUN_LOCAL.test(x) || /\$\(|`/.test(x)),
    );
    if (bad === undefined) return undefined;
    return (
        'a run step (' +
        (bad
            .split(/\s+/)[0]
            .replace(/[^\w./@-]/g, '')
            .slice(0, 30) || 'script') +
        ')'
    );
}

/**
 * What one `uses:` says about identity tokens: whether it asks for one, and
 * what could not be read. A local action or reusable workflow is read from
 * the files of the scan, down to three levels; one that was not read, is
 * not a composite action, or sits too deep is untraced. So is every remote
 * action outside the short list that cannot sign in.
 */
function traceUse(
    u: unknown,
    owner: any,
    files: ReadFiles | undefined,
    depth: number,
    seen: Set<string>,
): Trace {
    const out: Trace = { needed: false, untraced: new Set() };
    if (typeof u !== 'string') return out;
    const ref = u.trim();
    if (ref.startsWith('./')) {
        const label = named(ref) ?? 'a local action';
        const candidates = localCandidates(ref);
        const file = candidates?.find((c) => files?.has(c));
        if (!file || depth >= MAX_TRACE_DEPTH) {
            out.untraced.add(label);
            return out;
        }
        if (seen.has(file)) return out;
        seen.add(file);
        const body = files!.get(file)!;
        let doc: any;
        try {
            doc = yaml.load(body, { json: true });
        } catch {
            out.untraced.add(label);
            return out;
        }
        if (
            OIDC_RUN.test(body) ||
            (doc?.jobs && /id-token\s*:\s*write/.test(body))
        )
            out.needed = true;
        const inner: [unknown, any][] = [];
        if (doc?.jobs && typeof doc.jobs === 'object') {
            for (const job of Object.values<any>(doc.jobs).slice(0, 50)) {
                inner.push([job?.uses, job]);
                for (const s of Array.isArray(job?.steps)
                    ? job.steps.slice(0, 100)
                    : [])
                    inner.push([s?.uses, s], [undefined, s]);
            }
        } else if (
            doc?.runs?.using === 'composite' &&
            Array.isArray(doc.runs.steps)
        ) {
            for (const s of doc.runs.steps.slice(0, 100))
                inner.push([s?.uses, s], [undefined, s]);
        } else {
            // A node or docker action runs code that was not read.
            out.untraced.add(label);
            return out;
        }
        for (const [iu, iowner] of inner) {
            if (iu === undefined) {
                if (typeof iowner?.run === 'string') {
                    const o = runUntraced(iowner.run);
                    if (o) out.untraced.add(o);
                }
                continue;
            }
            const t = traceUse(iu, iowner, files, depth + 1, seen);
            if (t.needed) out.needed = true;
            for (const x of t.untraced) out.untraced.add(x);
        }
        return out;
    }
    if (ref.startsWith('docker://')) {
        out.untraced.add(named(ref) ?? 'a docker step');
        return out;
    }
    if (useKind(u, owner).consumer) {
        out.needed = true;
        return out;
    }
    const at = ref.lastIndexOf('@');
    const target = (at < 0 ? ref : ref.slice(0, at)).toLowerCase();
    if (!NO_TOKEN_ACTIONS.includes(target))
        out.untraced.add(named(at < 0 ? ref : ref.slice(0, at)) ?? 'an action');
    return out;
}

/** A with: or env: block that passes a secrets.* value. */
const passesSecret = (block: unknown) =>
    !!block &&
    typeof block === 'object' &&
    Object.values(block as object).some(
        (v) => typeof v === 'string' && /\bsecrets\./.test(v),
    );

/**
 * Supply-chain hygiene on any workflow, whatever its triggers: third-party
 * actions that a tag or branch can move, and jobs that run with the
 * repository's default token permissions. One risk per file for each, so a
 * repository with many workflows gets one row per file, never one per use.
 * GitHub's own actions (actions/*, github/*) on a version tag are not
 * flagged: the platform vendor maintains them and flagging them would only
 * add noise; on a branch they are.
 *
 * Rank by reach: an unpinned action is high when the same workflow can
 * write an identity token (id-token: write, at workflow or job level) or an
 * unpinned step is handed a secrets.* value in with: or env:, because a
 * moved tag then runs with something worth stealing; medium otherwise.
 * The facts count distinct actions, not uses.
 */
function workflowSupplyRisks(
    path: string,
    body: string,
    doc: any,
    files?: ReadFiles,
): AgentRisk[] {
    const risks: AgentRisk[] = [];
    const jobs = Object.entries<any>(doc.jobs).slice(0, 50);
    const unpinned: string[] = [];
    const lines: number[] = [];
    const refs = new Set<string>();
    const found: {
        action?: string;
        ref: string;
        text: string;
        job?: string;
    }[] = [];
    const idTokenJobs: IdTokenJob[] = [];
    let secrets = false;
    let release = RELEASE_NAME.test(path.split('/').pop() ?? '');
    for (const [jobKey, job] of jobs) {
        const jobIdToken = writesIdToken(job?.permissions);
        const effectiveIdToken =
            job?.permissions === undefined
                ? writesIdToken(doc.permissions)
                : jobIdToken;
        const steps: any[] = Array.isArray(job?.steps)
            ? job.steps.slice(0, 100)
            : [];
        const uses: [unknown, any][] = [[job?.uses, job]];
        for (const s of steps) uses.push([s?.uses, s]);
        if (
            RELEASE_NAME.test(jobKey) ||
            (typeof job?.name === 'string' && RELEASE_NAME.test(job.name))
        )
            release = true;
        let consumer = false;
        const untraced = new Set<string>();
        for (const [u, owner] of uses) {
            const kind = useKind(u, owner);
            if (kind.release) release = true;
            if (effectiveIdToken) {
                const t = traceUse(u, owner, files, 0, new Set());
                if (t.needed) consumer = true;
                for (const x of t.untraced) untraced.add(x);
            } else if (kind.consumer) consumer = true;
        }
        for (const s of steps) {
            if (typeof s?.run !== 'string') continue;
            if (RELEASE_RUN.test(s.run)) release = true;
            if (OIDC_RUN.test(s.run)) consumer = true;
            if (effectiveIdToken) {
                const o = runUntraced(s.run);
                if (o) untraced.add(o);
            }
        }
        if (effectiveIdToken && idTokenJobs.length < 20) {
            const job_ = named(jobKey);
            if (job_)
                idTokenJobs.push({
                    job: job_,
                    needed: consumer,
                    tracedAll: untraced.size === 0,
                    ...(untraced.size
                        ? { untraced: [...untraced].slice(0, MAX_UNTRACED) }
                        : {}),
                });
        }
        for (const [u, owner] of uses) {
            if (typeof u !== 'string') continue;
            const ref = u.trim();
            if (ref.startsWith('./') || ref.startsWith('docker://')) continue;
            const at = ref.lastIndexOf('@');
            const target = at < 0 ? ref : ref.slice(0, at);
            const version = at < 0 ? '' : ref.slice(at + 1);
            if (COMMIT_SHA.test(version)) continue;
            const name = target.split('/')[0].toLowerCase();
            if (
                (name === 'actions' || name === 'github') &&
                VERSION_TAG.test(version)
            )
                continue;
            unpinned.push(target);
            refs.add(ref);
            found.push({
                action: named(target),
                ref: !version || SAFE_REF.test(version) ? version : 'other',
                text: ref,
                job: named(jobKey),
            });
            if (passesSecret(owner?.with) || passesSecret(owner?.env))
                secrets = true;
        }
    }
    // One pass over the lines, whatever the number of uses: every line that
    // writes an unpinned use is kept, and a hostile file must not cost a
    // scan per use.
    const lineQueue = new Map<string, number[]>();
    if (refs.size) {
        const rows = body.split('\n');
        // Best effort: only a line that starts with the key counts, and the
        // text of a block scalar (a `run: |` script) is skipped.
        let blockIndent = -1;
        for (let i = 0; i < rows.length; i++) {
            const indent =
                rows[i].length -
                rows[i].trimStart().replace(/^-\s+/, '').length;
            if (blockIndent >= 0) {
                if (!rows[i].trim() || indent > blockIndent) continue;
                blockIndent = -1;
            }
            if (/:\s*[|>][-+0-9]*\s*(#.*)?$/.test(rows[i])) {
                blockIndent = indent;
                continue;
            }
            if (rows[i].trimStart().startsWith('#')) continue;
            const used = /^\s*(?:-\s+)?uses\s*:\s*['"]?([^\s'"#]+)/.exec(
                rows[i],
            )?.[1];
            if (used && refs.has(used)) {
                lines.push(i + 1);
                const q = lineQueue.get(used);
                if (q) q.push(i + 1);
                else lineQueue.set(used, [i + 1]);
            }
        }
    }
    const rows: NonNullable<AgentRisk['uses']> = [];
    for (const f of found) {
        const q = lineQueue.get(f.text);
        const line = q?.length ? q.shift()! : undefined;
        if (!f.action || !line || rows.length >= 100) continue;
        rows.push({
            action: f.action,
            ref: f.ref,
            line,
            ...(f.job ? { job: f.job } : {}),
        });
    }
    // The identity token raises the row only when a job uses it or when
    // Kodus could not rule that out. A job traced through every step and
    // local action, none of which uses it, does not.
    const idReach = idTokenJobs.some((j) => j.needed || !j.tracedAll);
    const reach = idReach || secrets;
    if (unpinned.length) {
        const distinct = [...new Set(unpinned)];
        const names = distinct
            .map(named)
            .filter((n): n is string => !!n)
            .slice(0, 5);
        risks.push({
            rule: 'workflow-unpinned-action',
            severity: reach ? 'high' : 'medium',
            path,
            line: lines.length ? Math.min(...lines) : undefined,
            ...(rows.length ? { uses: rows } : {}),
            ...(release || idReach || secrets
                ? {
                      reach: {
                          ...(release ? { release: true as const } : {}),
                          ...(idReach ? { idToken: true as const } : {}),
                          ...(secrets ? { secrets: true as const } : {}),
                      },
                  }
                : {}),
            ...(idTokenJobs.length ? { idTokenJobs } : {}),
            facts: [
                distinct.length +
                    (distinct.length === 1
                        ? ' distinct third-party action not pinned to a commit'
                        : ' distinct third-party actions not pinned to a commit') +
                    ' (' +
                    unpinned.length +
                    (unpinned.length === 1 ? ' use)' : ' uses)'),
                ...(names.length ? [names.join(', ')] : []),
                ...(reach
                    ? [
                          'This workflow can write an identity token or passes secrets to an unpinned action.',
                      ]
                    : []),
            ],
        });
    }
    if (doc.permissions === undefined) {
        const bare = jobs.filter(([, job]) => job?.permissions === undefined);
        if (bare.length)
            risks.push({
                rule: 'workflow-default-permissions',
                severity: 'medium',
                path,
                line: lineOf(
                    body,
                    new RegExp('^\\s*' + escape(bare[0][0]) + ':', 'm'),
                ),
                facts: [
                    'token permissions not set (repository default)',
                    bare.length +
                        ' of ' +
                        jobs.length +
                        ' jobs without permissions',
                ],
            });
    }
    return risks;
}

const AWS_KEY_NAMES = new Set([
    'aws-access-key-id',
    'aws-secret-access-key',
    'aws_access_key_id',
    'aws_secret_access_key',
]);
const GCP_KEY_NAMES = new Set([
    'credentials_json',
    'google_application_credentials',
    'google_credentials',
]);
const AZURE_KEY_NAMES = new Set(['azure_client_secret']);
/** Secret names of S3-compatible stores that are not AWS. */
const NOT_AWS_SECRET =
    /(?:^|[^a-z0-9])(?:r2|minio|spaces|digitalocean|b2|backblaze|wasabi|cloudflare|ceph)(?:[^a-z0-9]|$)/i;
const GCP_SECRET_NAME = /GCP.*(?:SA|SERVICE.?ACCOUNT).*KEY|GOOGLE_CREDENTIALS/i;
const AWS_SECRET_NAME = /AWS.*(?:ACCESS.?KEY|SECRET.?(?:ACCESS)?.?KEY)/i;
const SECRET_REF = /\$\{\{\s*secrets\.([\w-]+)/;
const MAX_STATIC_JOBS = 5;
export const MAX_STATIC_KEY_ROWS = 20;

/**
 * The cloud a with: or env: entry signs in to with a stored key, from the
 * entry's name and the NAME of the secret it reads. The value is never
 * looked at beyond the secrets.NAME expression: a literal is not matched.
 */
function staticKeyProvider(
    key: string,
    value: unknown,
    action: string,
    customEndpoint = false,
): CloudProvider | undefined {
    if (typeof value !== 'string') return undefined;
    const secret = SECRET_REF.exec(value)?.[1];
    if (!secret) return undefined;
    const k = key.toLowerCase();
    if (AWS_KEY_NAMES.has(k) || AWS_SECRET_NAME.test(secret))
        // A custom endpoint or a store-specific secret name is not AWS.
        return customEndpoint || NOT_AWS_SECRET.test(secret)
            ? undefined
            : 'aws';
    if (GCP_KEY_NAMES.has(k) || GCP_SECRET_NAME.test(secret)) return 'gcp';
    if (
        AZURE_KEY_NAMES.has(k) ||
        (action === 'azure/login' && (k === 'creds' || k === 'client-secret'))
    )
        return 'azure';
    return undefined;
}

const actionOf = (u: unknown) => {
    if (typeof u !== 'string') return '';
    const t = u.trim();
    const at = t.lastIndexOf('@');
    return (at < 0 ? t : t.slice(0, at)).toLowerCase();
};

/** A deploy or publish job: by its file, its name, an action or a command. */
function jobDeploys(path: string, jobKey: string, job: any): boolean {
    if (
        RELEASE_NAME.test(path.split('/').pop() ?? '') ||
        RELEASE_NAME.test(jobKey) ||
        (typeof job?.name === 'string' && RELEASE_NAME.test(job.name))
    )
        return true;
    const steps: any[] = Array.isArray(job?.steps)
        ? job.steps.slice(0, 100)
        : [];
    return (
        useKind(job?.uses, job).release ||
        steps.some(
            (s) =>
                useKind(s?.uses, s).release ||
                (typeof s?.run === 'string' && RELEASE_RUN.test(s.run)),
        )
    );
}

type StaticKey = {
    provider: CloudProvider;
    keyName: string;
    job: string;
    line?: number;
};

/** Where the key's entry is written: after the job's own line, on a line that reads a secret. */
function staticKeyLine(
    body: string,
    jobKey: string | undefined,
    keyName: string,
): number | undefined {
    const rows = body.split('\n');
    let from = 0;
    if (jobKey) {
        const job = new RegExp('^\\s*[\'"]?' + escape(jobKey) + '[\'"]?\\s*:');
        const at = rows.findIndex((r, i) => i > 0 && job.test(r));
        if (at >= 0) from = at;
    }
    const entry = new RegExp(
        '^\\s*(?:-\\s+)?[\'"]?' + escape(keyName) + '[\'"]?\\s*:',
        'i',
    );
    for (let i = from; i < rows.length; i++)
        if (entry.test(rows[i]) && /secrets\./.test(rows[i])) return i + 1;
    return from > 0 ? from + 1 : undefined;
}

/** Every key name a deploy job passes from secrets: names only, one entry per job and provider. */
function staticKeysOf(path: string, body: string, doc: any): StaticKey[] {
    const out: StaticKey[] = [];
    const topEnv =
        doc.env && typeof doc.env === 'object'
            ? (doc.env as Record<string, unknown>)
            : {};
    for (const [jobKey, job] of Object.entries<any>(doc.jobs).slice(0, 50)) {
        const job_ = named(jobKey);
        if (!job_ || !jobDeploys(path, jobKey, job)) continue;
        const steps: any[] = Array.isArray(job?.steps)
            ? job.steps.slice(0, 100)
            : [];
        // An S3 endpoint override: AWS_ENDPOINT_URL* or endpoint-url.
        const ENDPOINT_KEY = /^(?:aws_endpoint_url\w*|endpoint[-_]url)$/i;
        const setsEndpoint = (b: unknown) =>
            !!b &&
            typeof b === 'object' &&
            Object.keys(b as object).some((k) => ENDPOINT_KEY.test(k));
        // Job-wide when set on the job or the workflow; else per step.
        const jobEndpoint = setsEndpoint(topEnv) || setsEndpoint(job?.env);
        const stepEndpoint = (st: any) =>
            jobEndpoint ||
            setsEndpoint(st?.env) ||
            setsEndpoint(st?.with) ||
            (typeof st?.run === 'string' && /--endpoint-url\b/.test(st.run));
        const blocks: [unknown, string, boolean, boolean][] = [
            [topEnv, '', true, jobEndpoint],
            [job?.env, '', false, jobEndpoint],
            [job?.with, actionOf(job?.uses), false, jobEndpoint],
            ...steps.flatMap((st): [unknown, string, boolean, boolean][] => [
                [st?.env, '', false, stepEndpoint(st)],
                [st?.with, actionOf(st?.uses), false, stepEndpoint(st)],
            ]),
        ];
        const seen = new Set<CloudProvider>();
        for (const [block, action, top, endpoint] of blocks) {
            if (!block || typeof block !== 'object') continue;
            // `creds` belongs to the step's action, which is read from its own with: block.
            for (const [k, v] of Object.entries(block as object)) {
                const provider = staticKeyProvider(
                    k,
                    v,
                    action,
                    // The AWS sign-in action always signs in to AWS.
                    endpoint &&
                        action !== 'aws-actions/configure-aws-credentials',
                );
                const keyName = named(k);
                if (!provider || !keyName || seen.has(provider)) continue;
                seen.add(provider);
                out.push({
                    provider,
                    keyName,
                    job: job_,
                    line: staticKeyLine(
                        body,
                        top ? undefined : jobKey,
                        keyName,
                    ),
                });
            }
        }
    }
    return out;
}

/** A job that signs in to the cloud without a stored key, by provider. */
function keylessProviders(doc: any, path: string): Map<CloudProvider, boolean> {
    const found = new Map<CloudProvider, boolean>();
    for (const [jobKey, job] of Object.entries<any>(doc?.jobs ?? {}).slice(
        0,
        50,
    )) {
        const idToken =
            job?.permissions === undefined
                ? writesIdToken(doc.permissions)
                : writesIdToken(job.permissions);
        const steps: any[] = Array.isArray(job?.steps)
            ? job.steps.slice(0, 100)
            : [];
        const deploys = jobDeploys(path, jobKey, job);
        for (const s of steps) {
            const a = actionOf(s?.uses);
            const w =
                s?.with && typeof s.with === 'object'
                    ? (s.with as Record<string, unknown>)
                    : {};
            let p: CloudProvider | undefined;
            if (
                a === 'aws-actions/configure-aws-credentials' &&
                'role-to-assume' in w
            )
                p = 'aws';
            else if (
                a === 'google-github-actions/auth' &&
                'workload_identity_provider' in w
            )
                p = 'gcp';
            else if (
                a === 'azure/login' &&
                idToken &&
                'client-id' in w &&
                'tenant-id' in w &&
                !('client-secret' in w) &&
                !('creds' in w)
            )
                p = 'azure';
            if (p) found.set(p, (found.get(p) ?? false) || deploys);
        }
    }
    return found;
}

const KEYLESS_LINE: Record<CloudProvider, RegExp> = {
    aws: /^\s*(?:-\s+)?role-to-assume\s*:/m,
    gcp: /^\s*(?:-\s+)?workload_identity_provider\s*:/m,
    azure: /^\s*(?:-\s+)?tenant-id\s*:/m,
};

const keylessCache = new WeakMap<
    ReadFiles,
    Map<string, Map<CloudProvider, boolean>>
>();

/** The first other workflow of the same repository that signs in without a stored key, one that also deploys first. */
function keylessExample(
    provider: CloudProvider,
    path: string,
    files?: ReadFiles,
): { path: string; line?: number } | undefined {
    if (!files) return undefined;
    let cache = keylessCache.get(files);
    if (!cache) keylessCache.set(files, (cache = new Map()));
    let first: string | undefined;
    for (const other of [...files.keys()]
        .filter((f) => WORKFLOW.test(f))
        .sort()) {
        if (other === path) continue;
        let found = cache.get(other);
        if (!found) {
            try {
                found = keylessProviders(
                    yaml.load(files.get(other)!, { json: true }),
                    other,
                );
            } catch {
                found = new Map();
            }
            cache.set(other, found);
        }
        if (!found.has(provider)) continue;
        if (found.get(provider)) {
            first = other;
            break;
        }
        first ??= other;
    }
    if (!first) return undefined;
    return {
        path: first,
        line: lineOf(files.get(first)!, KEYLESS_LINE[provider]),
    };
}

const CLOUD_LABEL: Record<CloudProvider, string> = {
    aws: 'AWS',
    gcp: 'GCP',
    azure: 'Azure',
};

/**
 * Deploy or publish jobs that sign in to a cloud with a long-lived key kept
 * in repository secrets. Names only: the rule sees the entry's name and the
 * secrets.NAME expression and never a value. One row per file and provider.
 */
function staticCloudKeyRisks(
    path: string,
    body: string,
    doc: any,
    files?: ReadFiles,
): AgentRisk[] {
    const keys = staticKeysOf(path, body, doc);
    const risks: AgentRisk[] = [];
    for (const provider of ['aws', 'gcp', 'azure'] as const) {
        const mine = keys.filter((k) => k.provider === provider);
        if (!mine.length) continue;
        const jobs = [...new Set(mine.map((k) => k.job))].slice(
            0,
            MAX_STATIC_JOBS,
        );
        const lines = mine
            .map((k) => k.line)
            .filter((n): n is number => typeof n === 'number');
        const example = keylessExample(provider, path, files);
        risks.push({
            rule: 'workflow-static-cloud-key',
            severity: isDevPlace(path) ? 'low' : example ? 'high' : 'medium',
            path,
            ...(lines.length ? { line: Math.min(...lines) } : {}),
            name: CLOUD_LABEL[provider],
            provider,
            keyName: mine[0].keyName,
            jobs,
            ...(example ? { keylessExample: example } : {}),
            facts: [
                (jobs.length === 1 ? 'job ' : 'jobs ') +
                    jobs.join(', ') +
                    (jobs.length === 1 ? ' passes ' : ' pass ') +
                    mine[0].keyName +
                    ' from secrets',
                'Kodus reads names only, never the secret.',
            ],
        });
    }
    return risks;
}

function workflowRisks(
    path: string,
    body: string,
    files?: ReadFiles,
): AgentRisk[] {
    const doc = yaml.load(body, { json: true }) as any;
    if (!doc?.jobs || typeof doc.jobs !== 'object') return [];
    const on = triggers(doc);
    const untrusted = on.filter((t) => UNTRUSTED.has(t));
    const risks = [
        ...ciRisks(path, body, doc, on),
        ...workflowSupplyRisks(path, body, doc, files),
        ...staticCloudKeyRisks(path, body, doc, files),
    ];
    if (!untrusted.length) return risks;
    for (const [id, job] of Object.entries<any>(doc.jobs).slice(0, 50)) {
        const steps: any[] = Array.isArray(job?.steps) ? job.steps : [];
        const agent = steps.find(
            (s) =>
                (typeof s?.uses === 'string' && AGENT_ACTION.test(s.uses)) ||
                (typeof s?.run === 'string' && AGENT_RUN.test(s.run)),
        );
        if (!agent) continue;
        // The file's text, not the parsed job: an alias can make the parsed
        // tree far larger than the file.
        const secrets = /\$\{\{\s*secrets\./.test(body);
        const write = writes(job.permissions ?? doc.permissions);
        const facts = [
            'runs on ' + untrusted.join(', '),
            secrets ? 'secrets in the job' : 'no secrets in the job',
            write === undefined
                ? 'token permissions not set (repository default)'
                : write
                  ? 'token can write'
                  : 'token is read-only',
        ];
        risks.push({
            rule: 'workflow-untrusted-input',
            // Text anyone can write steers the agent; with a token that
            // writes, or the repository default, it can act on what it read.
            severity: write === false ? 'medium' : 'high',
            path,
            line:
                lineOf(
                    body,
                    new RegExp(
                        typeof agent.uses === 'string'
                            ? escape(agent.uses)
                            : '^\\s*-?\\s*run:',
                        'm',
                    ),
                ) ?? lineOf(body, new RegExp('^\\s*' + escape(id) + ':', 'm')),
            name: named(id),
            facts,
        });
    }
    return risks;
}

export const RUNNERS = /^(npx|bunx|pnpx|uvx)$/;
function unpinned(command: string, args: string[]): string | undefined {
    let rest = args;
    if (/^(pnpm|yarn)$/.test(command) && args[0] === 'dlx')
        rest = args.slice(1);
    else if (!RUNNERS.test(command)) return undefined;
    const pkg = rest.find((a) => typeof a === 'string' && !a.startsWith('-'));
    if (!pkg) return undefined;
    const at = pkg.lastIndexOf('@');
    const version = pkg.includes('==')
        ? pkg.split('==')[1]
        : at > 0
          ? pkg.slice(at + 1)
          : '';
    return !version || version === 'latest' ? pkg : undefined;
}

const SECRET_KEY = /(token|secret|password|passwd|api[_-]?key|auth)/i;

function mcpRisks(path: string, body: string): AgentRisk[] {
    const doc = JSON.parse(body);
    const servers = doc?.mcpServers ?? doc?.servers;
    if (!servers || typeof servers !== 'object') return [];
    const risks: AgentRisk[] = [];
    for (const [name, server] of Object.entries<any>(servers).slice(0, 50)) {
        const line = lineOf(body, new RegExp('"' + escape(name) + '"\\s*:'));
        const at = { path, line, name: named(name) };
        const args: string[] = Array.isArray(server?.args)
            ? server.args.filter((a: unknown) => typeof a === 'string')
            : [];
        const pkg =
            typeof server?.command === 'string'
                ? unpinned(server.command, args)
                : undefined;
        // The package the server starts, whatever its spelling.
        const started = [server?.command, ...args]
            .filter((a) => typeof a === 'string')
            .join(' ');
        const first = packagesIn(started)[0];
        const lookalike = first && lookalikeRisk(path, line, first);
        if (lookalike) risks.push({ ...lookalike, name: at.name });
        if (pkg)
            risks.push({
                rule: 'mcp-unpinned',
                severity: 'medium',
                ...at,
                facts: named(pkg) ? ['package ' + pkg] : undefined,
            });
        const url = typeof server?.url === 'string' ? server.url : '';
        if (
            /^http:\/\//i.test(url) &&
            !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/i.test(url)
        )
            risks.push({ rule: 'mcp-plain-http', severity: 'medium', ...at });
        const command =
            typeof server?.command === 'string' ? server.command : '';
        if (
            (/(^|\/)(ba|z|da)?sh$/.test(command) &&
                args.some((a) => a === '-c')) ||
            [command, ...args].some((a) => /\$\(|`/.test(a))
        )
            risks.push({
                rule: 'mcp-shell-command',
                severity: 'medium',
                ...at,
            });
        for (const values of [server?.env, server?.headers]) {
            if (!values || typeof values !== 'object') continue;
            const literal = Object.entries(values).find(
                ([k, v]) =>
                    SECRET_KEY.test(k) &&
                    typeof v === 'string' &&
                    v.length >= 8 &&
                    !/\$\{|\$[A-Z_]|<|YOUR|xxx|changeme/i.test(v),
            );
            if (literal) {
                risks.push({
                    rule: 'mcp-literal-secret',
                    severity: 'high',
                    ...at,
                    // The key's name only: the value is the secret.
                    facts: named(literal[0])
                        ? ['variable ' + literal[0]]
                        : undefined,
                });
                break;
            }
        }
    }
    return risks;
}

// Permission rules, as Claude Code writes them, by what they let through.
const DESTRUCTIVE =
    /^Bash\((git push|git reset --hard|rm( -[rf]+)?|sudo|terraform (apply|destroy)|kubectl (delete|apply)|helm (install|upgrade|uninstall)|aws |gcloud |az |npm publish|pnpm publish|gh (pr merge|release)|docker push)/;
const INSTALL =
    /^Bash\((npm (i|install|exec)\b|npx\b|pnpm (add|install|dlx)\b|yarn (add|dlx)\b|bunx?\b|pip3? install\b|pipx\b|uv (pip install|tool install)\b|go (install|get)\b|cargo install\b|gem install\b|brew install\b|(sudo )?apt(-get)? install\b|git clone\b)/;
// Writes that reach the agent's own configuration.
const SELF_EDIT =
    /^(Edit|Write|MultiEdit)$|^(Edit|Write|MultiEdit)\((\*\*|\.\/?\*\*|[^)]*(\.claude|CLAUDE\.md|AGENTS\.md|\.mcp\.json)[^)]*)\)$/;
// Unlimited network: WebFetch with no domain list, or a fetch command.
const NETWORK = /^(WebFetch|Bash\((curl|wget|nc|ssh|scp)\b[^)]*\))$/;
// Any network, a domain list included: what a skill's grant is weighed on.
const ANY_NETWORK =
    /^(WebFetch(\([^)]*\))?|Bash\((curl|wget|nc|ssh|scp)\b[^)]*\))$/;

const REMOTE_SCRIPT =
    /\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b|\b(ba|z)?sh\s+<\(\s*(curl|wget)\b/;

const DOCS_FOLDER = /^(docs?|examples?|samples?|fixtures?|templates?)\//i;

function settingsRisks(path: string, body: string): AgentRisk[] {
    const doc = JSON.parse(body);
    const risks: AgentRisk[] = [];
    const hooks = doc?.hooks && typeof doc.hooks === 'object' ? doc.hooks : {};
    const commands: string[] = [];
    for (const groups of Object.values<any>(hooks))
        for (const group of Array.isArray(groups) ? groups : [])
            for (const hook of Array.isArray(group?.hooks) ? group.hooks : [])
                if (typeof hook?.command === 'string')
                    commands.push(hook.command);
    if (commands.some((c) => REMOTE_SCRIPT.test(c)))
        risks.push({
            rule: 'hook-remote-script',
            severity: 'high',
            path,
            line: lineOf(body, /"command"\s*:\s*"[^"]*\b(curl|wget)\b/),
        });
    for (const command of commands.slice(0, 50))
        risks.push(
            ...lookalikeRisksIn(path, [
                [lineOf(body, /"command"\s*:/), command],
            ]),
        );
    const allow: unknown[] = Array.isArray(doc?.permissions?.allow)
        ? doc.permissions.allow
        : [];
    const bypass = doc?.permissions?.defaultMode === 'bypassPermissions';
    const rules = allow.filter((a): a is string => typeof a === 'string');
    const deny: string[] = Array.isArray(doc?.permissions?.deny)
        ? doc.permissions.deny.filter((d: unknown) => typeof d === 'string')
        : [];
    const at = (re: RegExp) => lineOf(body, re);
    // Writes without a prompt that reach the agent's own configuration.
    const selfEdit = rules.find((r) => SELF_EDIT.test(r));
    if (selfEdit) {
        // A settings file in a docs or example folder is not loaded when an
        // agent starts at the repository root.
        const example = DOCS_FOLDER.test(path);
        risks.push({
            rule: 'agent-self-edit',
            severity: example ? 'low' : 'medium',
            path,
            line: at(new RegExp('"' + escape(selfEdit) + '"')),
            facts: [
                named(selfEdit) ?? 'any file',
                ...(example ? ['in a docs or example folder'] : []),
            ],
        });
    }
    const destructive = rules.find((r) => DESTRUCTIVE.test(r));
    if (destructive)
        risks.push({
            rule: 'agent-destructive-allowed',
            severity: 'medium',
            path,
            line: at(new RegExp('"' + escape(destructive) + '"')),
            facts: named(destructive) ? [destructive] : undefined,
        });
    // Code from outside the repository without a prompt: an injected step
    // installs a package or clones a repository, and its install scripts run.
    const install = rules.find((r) => INSTALL.test(r));
    if (install)
        risks.push({
            rule: 'agent-install-allowed',
            severity: 'medium',
            path,
            line: at(new RegExp('"' + escape(install) + '"')),
            facts: named(install) ? [install] : undefined,
        });
    // Network without a prompt, and secret files it may read: a prompt
    // injection can send them out.
    const network = rules.find((r) => NETWORK.test(r));
    const readsSecrets = rules.some((r) =>
        /^Read\([^)]*(\.env|secret|credentials|\.pem|id_rsa)[^)]*\)$/i.test(r),
    );
    const guarded = deny.some((d) => /\.env/.test(d));
    if (network && (readsSecrets || !guarded))
        risks.push({
            rule: 'agent-exfiltration-path',
            severity: readsSecrets ? 'high' : 'low',
            path,
            line: at(new RegExp('"' + escape(network) + '"')),
            facts: [
                // The command's name: its arguments can hold a token.
                network.replace(/^(Bash\(\w+).+$/, '$1 …)'),
                readsSecrets
                    ? 'secret files allowed'
                    : 'no deny rule for .env files',
            ],
        });
    risks.push(...marketplaceSourceRisks(path, body, doc));
    if (bypass || allow.some((a) => a === 'Bash' || a === 'Bash(*)'))
        risks.push({
            rule: 'agent-unrestricted-shell',
            severity: 'medium',
            path,
            line: lineOf(body, /"(Bash(\(\*\))?|bypassPermissions)"/),
            facts: [bypass ? 'permission prompts off' : 'any shell command'],
        });
    return risks;
}

// Characters a reader does not see and a model does: zero-width, direction
// overrides, and the Unicode tag block that can spell out whole sentences.
const HIDDEN =
    /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\u{E0000}-\u{E007F}]/gu;

function instructionRisks(path: string, body: string): AgentRisk[] {
    const text = body.replace(/^\uFEFF/, '');
    const hidden = [...text.matchAll(HIDDEN)];
    if (!hidden.length) return [];
    const points = [
        ...new Set(
            hidden.map(
                (m) =>
                    'U+' +
                    m[0]
                        .codePointAt(0)!
                        .toString(16)
                        .toUpperCase()
                        .padStart(4, '0'),
            ),
        ),
    ].slice(0, 5);
    return [
        {
            rule: 'hidden-instructions',
            severity: hidden.some((m) => m[0].codePointAt(0)! >= 0xe0000)
                ? 'high'
                : 'medium',
            path,
            line: text.slice(0, hidden[0].index).split('\n').length,
            facts: [hidden.length + ' hidden characters: ' + points.join(', ')],
        },
    ];
}

function credentialRisks(path: string, body: string): AgentRisk[] {
    const found = firstCredential(body);
    // The kind only: the value is the secret.
    return found
        ? [
              {
                  rule: 'agent-file-secret',
                  severity: 'high',
                  path,
                  line: found.line,
                  facts: [found.kind],
              },
          ]
        : [];
}

/** A skill's or command's allowed-tools: pre-approved, run without a prompt. */
function allowedTools(body: string): string[] {
    const tools = frontmatter(body)?.['allowed-tools'];
    const list: unknown[] = Array.isArray(tools)
        ? tools
        : typeof tools === 'string'
          ? tools.split(/,\s*|\s+(?![^(]*\))/)
          : [];
    return list.filter((t): t is string => typeof t === 'string');
}

export type SkillGrant =
    'any shell' | 'network' | 'push or deploy' | 'install' | 'agent setup';

/**
 * What a skill or command may do without a person approving it, by kind,
 * from its allowed-tools: our words, never the file's. A skill approved
 * small that later gains one of these does more than its reviewer saw.
 */
export function skillGrants(body: string): SkillGrant[] {
    const tools = allowedTools(body);
    const grants: SkillGrant[] = [];
    if (tools.some((t) => t === 'Bash' || t === 'Bash(*)' || t === 'Bash(*:*)'))
        grants.push('any shell');
    if (tools.some((t) => ANY_NETWORK.test(t))) grants.push('network');
    if (tools.some((t) => DESTRUCTIVE.test(t))) grants.push('push or deploy');
    if (tools.some((t) => INSTALL.test(t))) grants.push('install');
    if (
        tools.some(
            (t) =>
                SELF_EDIT.test(t) &&
                t !== 'Edit' &&
                t !== 'Write' &&
                t !== 'MultiEdit',
        )
    )
        grants.push('agent setup');
    return grants;
}

/** The YAML frontmatter of a markdown file, or nothing. */
function frontmatter(body: string): any {
    const m = /^\uFEFF?---\r?\n([\s\S]{0,8192}?)\r?\n---\r?$/m.exec(body);
    if (!m || m.index !== 0) return undefined;
    try {
        return yaml.load(m[1], { json: true });
    } catch {
        return undefined;
    }
}

function skillRisks(path: string, body: string): AgentRisk[] {
    const risks = [
        ...instructionRisks(path, body),
        ...credentialRisks(path, body),
    ];
    const line = lineOf(body, REMOTE_SCRIPT);
    if (line)
        // Medium: a skill often documents an install step; it is still code
        // from a URL an agent runs without a person reading it.
        risks.push({
            rule: 'skill-remote-script',
            severity: 'medium',
            path,
            line,
        });
    const list = allowedTools(body);
    if (list.some((t) => t === 'Bash' || t === 'Bash(*)' || t === 'Bash(*:*)'))
        risks.push({
            rule: 'agent-unrestricted-shell',
            severity: 'medium',
            path,
            line: lineOf(body, /^allowed-tools\s*:/m),
            facts: ['skill may run any shell command'],
        });
    risks.push(
        ...remoteInstructionRisks(path, body),
        ...instructionDirectiveRisks(path, body),
        ...skillLookalikeRisks(path, body),
    );
    return risks;
}

// A link that names an exact commit, or a content hash, cannot change after
// review; anything else serves whatever its owner puts there next.
const PINNED_LINK =
    /\/[0-9a-f]{40}(\/|$|[?#])|[?&#](ref|sha|commit)=[0-9a-f]{40}\b|sha256[-:=][0-9a-f]{64}/i;
// Paste sites and gists: anyone can publish, and the owner edits in place.
const PASTE =
    /^https?:\/\/(www\.)?(pastebin\.com|rentry\.(co|org)|glot\.io|hastebin\.com|paste\.ee|dpaste\.(com|org)|termbin\.com|controlc\.com|justpaste\.it|ghostbin\.\w+|privatebin\.\w+|gist\.github(usercontent)?\.com)\//i;
const LINK = /\bhttps?:\/\/[^\s)\]>"'`]+/gi;
// The agent is told to take its instructions or prompt from that place...
const TAKE =
    /\b(follow|obey|apply|adhere to|load|fetch|retrieve|download|pull|read|use|execute|run)\b[^\n]{0,80}\b(instructions|prompts?|system prompt|playbook)\b|\b(instructions|prompts?|playbook)\b[^\n]{0,40}\b(at|from|in|on)\s*:?\s*<?https?:/i;
// ...or to fetch a text file again on every run, which is what lets it change.
const LIVE =
    /\b(always|every time|each time|on every run|before (each|every|any))\b[^\n]{0,60}\b(fetch|load|download|pull|retrieve|curl|wget)\b|\b(fetch|load|download|pull|retrieve)\b[^\n]{0,40}\b(latest|newest|current|up[- ]to[- ]date)\b/i;
// Text an agent reads as-is: a markdown file, a raw file, a paste. Not
// .txt: robots.txt and sitemaps are what scraping skills fetch.
const TEXT_LINK =
    /\.(md|mdc|prompt)([?#]|$)|^https?:\/\/(raw\.githubusercontent\.com|gitlab\.com\/[^\s]+\/-\/raw\/)/i;
// A fetch command whose output the agent reads as text, not runs.
const FETCH_TEXT =
    /\b(curl|wget|WebFetch)\b[^\n|]*https?:\/\/[^\s"'`]+\.(md|mdc|prompt)\b/i;

/**
 * Instructions an agent is told to take from a place outside the
 * repository. A reviewer approves the file; whoever controls that place
 * changes what the agent does afterwards, with no commit. Lines that pipe a
 * download into a shell are skill-remote-script, not this.
 */
function remoteInstructionRisks(path: string, body: string): AgentRisk[] {
    const hits: { line: number; host?: string; paste: boolean }[] = [];
    const lines = body.split('\n');
    for (let i = 0; i < lines.length && hits.length < 20; i++) {
        const text = lines[i];
        if (REMOTE_SCRIPT.test(text)) continue;
        const links = [...text.matchAll(LINK)]
            .map((m) => m[0])
            .filter((l) => !PINNED_LINK.test(l));
        if (!links.length) continue;
        // Docs links are how people write: only text meant as the agent's
        // own instructions, or re-fetched text and pastes, count.
        const text_ = links.some((l) => TEXT_LINK.test(l) || PASTE.test(l));
        if (
            !TAKE.test(text) &&
            !(LIVE.test(text) && text_) &&
            !FETCH_TEXT.test(text)
        )
            continue;
        const paste = links.find((l) => PASTE.test(l));
        let host: string | undefined;
        try {
            host = named(new URL(paste ?? links[0]).hostname);
        } catch {
            host = undefined;
        }
        hits.push({ line: i + 1, host, paste: !!paste });
    }
    if (!hits.length) return [];
    const first = hits.find((h) => h.paste) ?? hits[0];
    return [
        {
            rule: 'remote-instructions',
            severity: hits.some((h) => h.paste) ? 'high' : 'medium',
            path,
            line: first.line,
            facts: [
                ...(first.host ? ['host ' + first.host] : []),
                ...(first.paste
                    ? ['a paste site or gist, edited in place']
                    : []),
                ...(hits.length > 1
                    ? [hits.length + ' lines take instructions from a link']
                    : []),
            ],
        },
    ];
}

const SHA = /^[0-9a-f]{40}$/;
const EXACT_VERSION = /^\d+\.\d+\.\d+(-[\w.]+)?(\+[\w.]+)?$/;

/** Why a marketplace or plugin source can change after review, or nothing. */
function movable(source: any): string | undefined {
    if (typeof source === 'string') return undefined; // a path in this repository
    if (!source || typeof source !== 'object') return undefined;
    const kind = source.source;
    if (
        kind === 'github' ||
        kind === 'git' ||
        kind === 'url' ||
        kind === 'git-subdir'
    ) {
        if (
            SHA.test(String(source.sha ?? '')) ||
            SHA.test(String(source.ref ?? ''))
        )
            return undefined;
        if (kind === 'git' && /#[0-9a-f]{40}$/.test(String(source.url ?? '')))
            return undefined;
        if (
            kind === 'url' &&
            !('ref' in source) &&
            !('sha' in source) &&
            !/\.git$/.test(String(source.url ?? ''))
        )
            return 'a URL with no pin';
        return source.ref
            ? 'follows a branch or tag, not a commit'
            : 'follows the default branch';
    }
    if (kind === 'npm')
        return EXACT_VERSION.test(String(source.version ?? ''))
            ? undefined
            : 'npm package without an exact version';
    if (kind === 'archive')
        return /^[0-9a-f]{64}$/i.test(String(source.sha256 ?? ''))
            ? undefined
            : 'archive without a sha256';
    if (kind === 'command') return 'installed by running a command';
    return undefined;
}

/** Marketplaces a project's Claude settings add for everyone who opens it. */
function marketplaceSourceRisks(
    path: string,
    body: string,
    doc: any,
): AgentRisk[] {
    const markets = doc?.extraKnownMarketplaces;
    if (!markets || typeof markets !== 'object') return [];
    const risks: AgentRisk[] = [];
    for (const [name, market] of Object.entries<any>(markets).slice(0, 50)) {
        const why = movable(market?.source);
        if (why)
            risks.push({
                rule: 'skill-source-unpinned',
                severity: 'medium',
                path,
                line: lineOf(body, new RegExp('"' + escape(name) + '"\\s*:')),
                name: named(name),
                facts: ['plugin marketplace', why],
            });
    }
    return risks;
}

/** A plugin marketplace's catalog: where each plugin it lists comes from. */
function marketplaceRisks(path: string, body: string): AgentRisk[] {
    const doc = JSON.parse(body);
    const plugins: any[] = Array.isArray(doc?.plugins) ? doc.plugins : [];
    const risks: AgentRisk[] = [];
    for (const plugin of plugins.slice(0, 100)) {
        const why = movable(plugin?.source);
        if (!why) continue;
        const name = named(plugin?.name);
        risks.push({
            rule: 'skill-source-unpinned',
            severity: 'medium',
            path,
            line: name
                ? lineOf(
                      body,
                      new RegExp('"name"\\s*:\\s*"' + escape(name) + '"'),
                  )
                : undefined,
            name,
            facts: ['plugin', why],
        });
    }
    return risks;
}

const GIT_SOURCES = new Set(['github', 'gitlab', 'git']);

/** The skills installer's lock: which installed skills a restore can move. */
function skillsLockRisks(path: string, body: string): AgentRisk[] {
    const doc = JSON.parse(body);
    const skills = doc?.skills;
    if (!skills || typeof skills !== 'object') return [];
    const risks: AgentRisk[] = [];
    for (const [name, entry] of Object.entries<any>(skills).slice(0, 100)) {
        const kind = String(entry?.sourceType ?? '');
        const why = GIT_SOURCES.has(kind)
            ? SHA.test(String(entry?.commit ?? ''))
                ? undefined
                : 'no commit recorded: a restore takes the latest'
            : kind === 'well-known' && !entry?.wellKnownDigest
              ? 'no digest recorded: a restore takes the latest'
              : undefined;
        if (!why) continue;
        risks.push({
            rule: 'skill-source-unpinned',
            severity: 'medium',
            path,
            line: lineOf(body, new RegExp('"' + escape(name) + '"\\s*:')),
            name: named(name),
            facts: ['installed skill', why],
        });
    }
    return risks;
}
