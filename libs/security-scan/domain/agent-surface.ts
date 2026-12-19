import * as yaml from 'js-yaml';
import { firstCredential } from './credential-shapes';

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
    | 'skill-grant-beyond-purpose';

export type AgentRisk = {
    rule: AgentRule;
    severity: 'critical' | 'high' | 'medium' | 'low';
    path: string;
    line?: number;
    /** A job, server or package name, only when it passes `named`. */
    name?: string;
    /** Facts the fix depends on, in our words (e.g. the triggers). */
    facts?: string[];
};

export const MCP =
    /(^|\/)(\.mcp\.json|\.cursor\/mcp\.json|\.vscode\/mcp\.json)$/;
export const SETTINGS = /(^|\/)\.claude\/settings(\.local)?\.json$/;
export const INSTRUCTIONS =
    /(^|\/)(CLAUDE\.md|AGENTS\.md|GEMINI\.md|\.cursorrules|\.windsurfrules|\.github\/copilot-instructions\.md|\.github\/instructions\/[^/]+\.md|\.cursor\/rules\/[^/]+\.mdc?)$/;
export const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
// Where agent skills and plugins come from: a plugin marketplace's catalog,
// and the lock file of the skills installer (vercel-labs/skills).
export const MARKETPLACE = /(^|\/)\.claude-plugin\/marketplace\.json$/;
export const SKILLS_LOCK = /(^|\/)skills-lock\.json$/;
// Skills, commands and subagents: instructions an agent follows, often with
// tools, loaded by name. Only the markdown; scripts a skill ships are code.
export const SKILL =
    /(^|\/)\.(claude|agents|codex|cursor|gemini|opencode)\/(skills\/[^/]+\/SKILL\.md|commands\/[^/]+\.md|agents\/[^/]+\.md)$/;

export const isAgentFile = (path: string) =>
    MCP.test(path) ||
    SETTINGS.test(path) ||
    INSTRUCTIONS.test(path) ||
    SKILL.test(path) ||
    WORKFLOW.test(path) ||
    MARKETPLACE.test(path) ||
    SKILLS_LOCK.test(path);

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

export function agentRisks(path: string, body: string): AgentRisk[] {
    const risks = agentRisksOf(path, body);
    if ((MCP.test(path) || SETTINGS.test(path)) && METADATA.test(body))
        risks.push({
            rule: 'agent-metadata-address',
            severity: 'high',
            path,
            line: lineOf(body, METADATA),
        });
    return risks;
}

function agentRisksOf(path: string, body: string): AgentRisk[] {
    try {
        if (WORKFLOW.test(path)) return workflowRisks(path, body);
        if (MCP.test(path)) return mcpRisks(path, body);
        if (SETTINGS.test(path)) return settingsRisks(path, body);
        if (INSTRUCTIONS.test(path))
            return [
                ...instructionRisks(path, body),
                ...credentialRisks(path, body),
                ...remoteInstructionRisks(path, body),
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

function workflowRisks(path: string, body: string): AgentRisk[] {
    const doc = yaml.load(body, { json: true }) as any;
    const untrusted = triggers(doc).filter((t) => UNTRUSTED.has(t));
    if (!untrusted.length || !doc?.jobs || typeof doc.jobs !== 'object')
        return [];
    const risks: AgentRisk[] = [];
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
    if (selfEdit)
        risks.push({
            rule: 'agent-self-edit',
            severity: 'medium',
            path,
            line: at(new RegExp('"' + escape(selfEdit) + '"')),
            facts: [named(selfEdit) ?? 'any file'],
        });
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
                network,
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
    const meta = frontmatter(body);
    const tools = meta?.['allowed-tools'];
    const list: unknown[] = Array.isArray(tools)
        ? tools
        : typeof tools === 'string'
          ? tools.split(/,\s*|\s+(?![^(]*\))/)
          : [];
    if (list.some((t) => t === 'Bash' || t === 'Bash(*)' || t === 'Bash(*:*)'))
        risks.push({
            rule: 'agent-unrestricted-shell',
            severity: 'medium',
            path,
            line: lineOf(body, /^allowed-tools\s*:/m),
            facts: ['skill may run any shell command'],
        });
    risks.push(
        ...grantRisks(
            path,
            body,
            meta,
            list.filter((t): t is string => typeof t === 'string'),
        ),
        ...remoteInstructionRisks(path, body),
    );
    return risks;
}

/**
 * What a skill's allowed-tools let it do without a prompt, against what its
 * name and description say it is for. allowed-tools pre-approves; the
 * description is what makes the model pick the skill. A skill that says it
 * explains code and may send requests out without asking does more than a
 * reviewer expects from its description. Editing files is left out: most
 * skills that write code need it, and a write to the agent's own setup is
 * agent-self-edit. Only our words leave: the grant, never the description.
 */
const GRANTS: {
    grant: string;
    tool: RegExp;
    purpose: RegExp;
}[] = [
    {
        grant: 'reach the network',
        tool: ANY_NETWORK,
        purpose:
            /\b(fetch\w*|download\w*|upload\w*|https?|api|apis|web|url|urls|requests?|sync\w*|crawl\w*|scrap\w*|search\w*|deploy\w*|publish\w*|release\w*|webhooks?|remote|online|internet|issues?|pull requests?|prs?|github|gitlab|bitbucket|slack|jira|linear|docs?|documentation)\b/i,
    },
    {
        grant: 'push, delete or deploy',
        tool: DESTRUCTIVE,
        purpose:
            /\b(push\w*|deploy\w*|release\w*|publish\w*|delet\w*|remov\w*|clean\w*|reset\w*|destroy\w*|migrat\w*|ship\w*|merg\w*|rollback|prune|infra\w*|terraform|kubernetes|k8s|kubectl|helm|docker|cloud|aws|gcp|azure|commit\w*|git)\b/i,
    },
    {
        grant: 'install packages or clone code',
        tool: INSTALL,
        purpose:
            /\b(install\w*|set ?up|setup|bootstrap\w*|dependenc\w*|packages?|upgrad\w*|updat\w*|scaffold\w*|init\w*|clon\w*|npm|pnpm|yarn|pip|cargo|deps)\b/i,
    },
];

function grantRisks(
    path: string,
    body: string,
    meta: any,
    tools: string[],
): AgentRisk[] {
    if (!tools.length) return [];
    const said = ['name', 'description', 'when_to_use']
        .map((k) => (typeof meta?.[k] === 'string' ? meta[k] : ''))
        .join(' ')
        .replace(/[-_]/g, ' ');
    const beyond = GRANTS.filter(
        (g) => tools.some((t) => g.tool.test(t)) && !g.purpose.test(said),
    ).map((g) => g.grant);
    if (!beyond.length) return [];
    return [
        {
            rule: 'skill-grant-beyond-purpose',
            // A person starts it by name: the model never picks it from text
            // it read, so a grant is a choice made in the open.
            severity:
                meta?.['disable-model-invocation'] === true ? 'low' : 'medium',
            path,
            line: lineOf(body, /^allowed-tools\s*:/m),
            facts: [
                'may ' + beyond.join(', ') + ' without asking',
                said.trim()
                    ? 'its name and description do not say so'
                    : 'it has no description',
            ],
        },
    ];
}

// A link that names an exact commit, or a content hash, cannot change after
// review; anything else serves whatever its owner puts there next.
const PINNED_LINK =
    /\/[0-9a-f]{40}(\/|$|[?#])|[?&#](ref|sha|commit)=[0-9a-f]{40}\b|sha256[-:=][0-9a-f]{64}/i;
// Paste sites and gists: anyone can publish, and the owner edits in place.
const PASTE =
    /^https?:\/\/(www\.)?(pastebin\.com|rentry\.(co|org)|glot\.io|hastebin\.com|paste\.ee|dpaste\.(com|org)|termbin\.com|controlc\.com|justpaste\.it|ghostbin\.\w+|privatebin\.\w+|gist\.github(usercontent)?\.com)\//i;
const LINK = /\bhttps?:\/\/[^\s)\]>"'`]+/gi;
// The agent is told to take its instructions from that place...
const TAKE =
    /\b(follow|obey|apply|adhere to|load|fetch|retrieve|download|pull|read|use|execute|run)\b[^\n]{0,80}\b(instructions?|prompts?|system prompt|rules|playbook|steps)\b|\b(instructions?|prompts?|rules|playbook|steps)\b[^\n]{0,40}\b(at|from|in|on)\s*:?\s*<?https?:/i;
// ...or to fetch it again on every run, which is what lets it change later.
const LIVE =
    /\b(always|every time|each time|on every run|before (each|every|any|starting|you start))\b[^\n]{0,60}\b(fetch|read|load|download|check|pull|retrieve|curl|wget)\b|\b(fetch|read|load|download|check|pull|retrieve)\b[^\n]{0,40}\b(latest|newest|current|up[- ]to[- ]date)\b/i;
// A fetch command whose output the agent reads as text, not runs.
const FETCH_TEXT =
    /\b(curl|wget|WebFetch)\b[^\n|]*https?:\/\/[^\s"'`]+\.(md|mdc|txt|prompt)\b/i;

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
        if (!TAKE.test(text) && !LIVE.test(text) && !FETCH_TEXT.test(text))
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
