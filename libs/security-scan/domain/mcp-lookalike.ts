import { KNOWN_PACKAGES } from './mcp-known-packages';
import type { AgentRisk } from './agent-surface';

/**
 * Package names that sit one edit from a widely used one, in the places an
 * agent runs a package it has not been shown: an MCP server's arguments, a
 * hook's command, an install line in a skill. A lead to check on the
 * registry, not proof: a name can be one edit from a famous one and still be
 * somebody's honest package.
 *
 * Scoped names are compared per segment, so a changed scope is caught
 * (`@playwrite/mcp`) as well as a changed name. Linear in the text, with a
 * cap on distinct names and hits.
 */

const MIN_LENGTH = 7;
const MAX_NAMES = 300;
const MAX_HITS = 20;
const MAX_LINE = 4000;

/** True when the two strings differ by exactly one insert, delete or swap-in. */
export function oneEditApart(a: string, b: string): boolean {
    if (a === b || Math.abs(a.length - b.length) > 1) return false;
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
    const [short, long] = a.length < b.length ? [a, b] : [b, a];
    return short.slice(i) === long.slice(i + 1);
}

const split = (name: string): { scope?: string; name: string } => {
    const m = /^(@[^/]+)\/(.+)$/.exec(name);
    return m ? { scope: m[1], name: m[2] } : { name };
};

const KNOWN = new Set(KNOWN_PACKAGES);
/** Real packages that sit one edit from a listed one: never a look-alike. */
const HONEST_NEIGHBOURS = new Set(['request', 'requests-oauthlib']);
const PARTS = KNOWN_PACKAGES.map((n) => ({ full: n, ...split(n) }));

/** The known name this one imitates, or nothing. */
export function lookalikeOf(candidate: string): string | undefined {
    const name = candidate.toLowerCase();
    if (
        name.length < MIN_LENGTH ||
        KNOWN.has(name) ||
        HONEST_NEIGHBOURS.has(name)
    )
        return undefined;
    const c = split(name);
    for (const k of PARTS) {
        if (!!c.scope !== !!k.scope) continue;
        if (!c.scope) {
            if (oneEditApart(c.name, k.name)) return k.full;
            continue;
        }
        if (
            (c.scope === k.scope && oneEditApart(c.name, k.name)) ||
            (c.name === k.name && oneEditApart(c.scope, k.scope!))
        )
            return k.full;
    }
    return undefined;
}

/** `name`, `name@1.2.3`, `@scope/name@1.2.3` or `name==1.2.3`, split. */
export function parseSpec(
    token: string,
): { name: string; pinned: boolean } | undefined {
    const spec = token.replace(/^[('"`]+|[)'"`,;.]+$/g, '');
    const m =
        /^((?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*)(?:@([^\s@]+)|(==|~=|>=|<=)([^\s,]+)|\[[^\]]*\])?$/i.exec(
            spec,
        );
    if (!m) return undefined;
    const version = m[2] ?? (m[3] === '==' ? m[4] : undefined);
    return {
        name: m[1],
        pinned: !!version && /^v?\d+\.\d+(\.\d+)?([-+][\w.]+)?$/.test(version),
    };
}

// A package manager's own words that are not names.
const FLAG_WITH_VALUE = new Set([
    '-r',
    '-c',
    '-e',
    '-i',
    '-f',
    '-t',
    '-p',
    '--index-url',
    '--extra-index-url',
    '--target',
    '--prefix',
    '--registry',
    '--package',
    '--from',
    '--with',
]);
const RUN =
    /\b(?:npx|bunx|pnpx|uvx|pnpm\s+dlx|yarn\s+dlx|npm\s+(?:i|install|add|exec)|pnpm\s+(?:add|install)|yarn\s+add|bun\s+add|pip3?\s+install|uv\s+(?:pip\s+install|tool\s+install|add)|pipx\s+(?:install|run))\b(?=([^\n]{0,300}))/g;

/** The package names a command line asks to run or install. */
export function packagesIn(line: string): { name: string; pinned: boolean }[] {
    const found: { name: string; pinned: boolean }[] = [];
    for (const m of line.slice(0, MAX_LINE).matchAll(RUN)) {
        const tokens = m[1].split(/[\s]+/).filter(Boolean);
        for (let i = 0; i < tokens.length && found.length < 40; i++) {
            const t = tokens[i];
            if (/^(&&|\|\||[|;&>])/.test(t)) break;
            if (t.startsWith('-')) {
                if (FLAG_WITH_VALUE.has(t)) i++;
                continue;
            }
            const spec = parseSpec(t);
            if (spec) found.push(spec);
            // A name closed by a quote, a backtick or a full stop ends the
            // command in prose: the words after it are not packages.
            if (/[`'")\].,;]$/.test(t)) break;
        }
    }
    return found;
}

const hit = (
    path: string,
    line: number | undefined,
    spec: { name: string; pinned: boolean },
    like: string,
): AgentRisk => ({
    rule: 'mcp-lookalike-package',
    severity: spec.pinned ? 'high' : 'medium',
    path,
    line,
    // Both names pass the registry's own character set, and the first is
    // ours: a lead to check, never a verdict.
    facts: [
        'one edit from ' + like,
        ...(/^[\w@./+-]{1,100}$/.test(spec.name)
            ? ['package ' + spec.name]
            : []),
        spec.pinned ? 'pinned to a version' : 'not pinned',
    ],
});

/** The risk for one package spec, when its name imitates a known one. */
export function lookalikeRisk(
    path: string,
    line: number | undefined,
    spec: { name: string; pinned: boolean },
): AgentRisk | undefined {
    const like = lookalikeOf(spec.name);
    return like ? hit(path, line, spec, like) : undefined;
}

/** Look-alike names across a set of command lines, one risk per name. */
export function lookalikeRisksIn(
    path: string,
    lines: Iterable<[number | undefined, string]>,
): AgentRisk[] {
    const risks: AgentRisk[] = [];
    const seen = new Set<string>();
    for (const [line, text] of lines) {
        if (risks.length >= MAX_HITS || seen.size >= MAX_NAMES) break;
        for (const spec of packagesIn(text)) {
            const key = spec.name.toLowerCase() + (spec.pinned ? '=' : '');
            if (seen.has(key)) continue;
            seen.add(key);
            const like = lookalikeOf(spec.name);
            if (like) risks.push(hit(path, line, spec, like));
        }
    }
    return risks;
}

/** Install lines in a skill's markdown, one pass. */
export function skillLookalikeRisks(path: string, body: string): AgentRisk[] {
    const lines = body.split('\n');
    return lookalikeRisksIn(
        path,
        (function* () {
            for (let i = 0; i < lines.length; i++)
                if (lines[i].length && RUN_HINT.test(lines[i]))
                    yield [i + 1, lines[i]] as [number, string];
        })(),
    );
}
const RUN_HINT = /\b(?:npx|bunx|pnpx|uvx|dlx|install|add|exec|pipx)\b/;
