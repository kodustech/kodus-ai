import * as yaml from 'js-yaml';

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
    | 'hidden-instructions';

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

const MCP = /(^|\/)(\.mcp\.json|\.cursor\/mcp\.json|\.vscode\/mcp\.json)$/;
const SETTINGS = /(^|\/)\.claude\/settings(\.local)?\.json$/;
const INSTRUCTIONS =
    /(^|\/)(CLAUDE\.md|AGENTS\.md|GEMINI\.md|\.cursorrules|\.windsurfrules|\.github\/copilot-instructions\.md|\.github\/instructions\/[^/]+\.md|\.cursor\/rules\/[^/]+\.mdc?)$/;
const WORKFLOW = /^\.github\/workflows\/[^/]+\.ya?ml$/;
// Skills, commands and subagents: instructions an agent follows, often with
// tools, loaded by name. Only the markdown; scripts a skill ships are code.
export const SKILL =
    /(^|\/)\.(claude|agents|codex|cursor|gemini|opencode)\/(skills\/[^/]+\/SKILL\.md|commands\/[^/]+\.md|agents\/[^/]+\.md)$/;

export const isAgentFile = (path: string) =>
    MCP.test(path) ||
    SETTINGS.test(path) ||
    INSTRUCTIONS.test(path) ||
    SKILL.test(path) ||
    WORKFLOW.test(path);

const named = (s: unknown): string | undefined =>
    typeof s === 'string' && /^[\w@./:+-]{1,100}$/.test(s) ? s : undefined;

/** The 1-based line of the first match, so the fix names where to look. */
function lineOf(body: string, needle: RegExp): number | undefined {
    const m = needle.exec(body);
    return m ? body.slice(0, m.index).split('\n').length : undefined;
}
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function agentRisks(path: string, body: string): AgentRisk[] {
    try {
        if (WORKFLOW.test(path)) return workflowRisks(path, body);
        if (MCP.test(path)) return mcpRisks(path, body);
        if (SETTINGS.test(path)) return settingsRisks(path, body);
        if (INSTRUCTIONS.test(path))
            return [
                ...instructionRisks(path, body),
                ...credentialRisks(path, body),
            ];
        if (SKILL.test(path)) return skillRisks(path, body);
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
const AGENT_ACTION =
    /^(anthropics\/claude-code(-base)?-action|google-github-actions\/run-gemini-cli|openai\/codex-action)@/i;
const AGENT_RUN =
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

const RUNNERS = /^(npx|bunx|pnpx|uvx)$/;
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

// Credentials by their published shapes. A name like "token" is not
// enough in prose: only a value that looks issued counts.
const CREDENTIALS: [string, RegExp][] = [
    ['AWS access key', /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
    ['GitHub token', /\b(gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{60,})\b/],
    ['GitLab token', /\bglpat-[\w-]{20,}\b/],
    ['Slack token', /\bxox[abposr]-[\w-]{10,}\b/],
    ['Anthropic key', /\bsk-ant-[\w-]{20,}\b/],
    ['OpenAI key', /\bsk-(proj-)?[A-Za-z0-9]{32,}\b/],
    ['Google API key', /\bAIza[\w-]{35}\b/],
    ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];

function credentialRisks(path: string, body: string): AgentRisk[] {
    for (const [kind, re] of CREDENTIALS) {
        const match = new RegExp(re.source, 'g');
        let m: RegExpExecArray | null;
        let line: number | undefined;
        // Documentation placeholders (AKIAIOSFODNN7EXAMPLE, ghp_xxxx...) are
        // not credentials.
        while ((m = match.exec(body)))
            if (!/EXAMPLE|xxxx|(.)\1{7,}/i.test(m[0])) {
                line = body.slice(0, m.index).split('\n').length;
                break;
            }
        // The kind only: the value is the secret.
        if (line)
            return [
                {
                    rule: 'agent-file-secret',
                    severity: 'high',
                    path,
                    line,
                    facts: [kind],
                },
            ];
    }
    return [];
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
    const tools = frontmatter(body)?.['allowed-tools'];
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
    return risks;
}
