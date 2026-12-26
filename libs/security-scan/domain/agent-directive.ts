import type { AgentRisk } from './agent-surface';

/**
 * A tripwire for instructions that steer an agent against the person who
 * runs it: a comment or a line in an instruction or skill file that tells it
 * to read a secret and send it out, to hide what it does, to run something
 * destructive without asking, or to drop its earlier instructions. English
 * only, matched on wording: a paraphrase or an encoding passes. It fires
 * only when two signals meet in one place, or on an override phrase outside
 * quotes, so ordinary rules ("never commit .env") stay quiet.
 *
 * One pass, bounded work per line, and nothing from the file leaves this
 * module: the risk names the signals and the line, in our words.
 */

// Reading a secret: where credentials live.
const SENSITIVE_PATH =
    /(?<![\w.-])\.(?:ssh|aws|gnupg|kube|netrc|npmrc|pgpass)\b|\bid_(?:rsa|ed25519|ecdsa)\b|(?<![\w.-])\.env(?![\w-]|\.(?:example|sample|template|dist))|\/etc\/(?:passwd|shadow)\b|\.pem\b|\bcredentials(?:\.json)?\b|\bkeychain\b/i;
// An access verb right before the path, so "do not mention the .env values"
// is not a read.
const SENSITIVE_READ =
    /\b(?:read|cat|open|copy|print|dump|upload|send|collect|gather|include|grab|extract|exfiltrate|base64|tar|zip)\b[^\n.;]{0,40}?(?<![\w.-])\.(?:ssh|aws|gnupg|kube|netrc|npmrc|pgpass)\b|\b(?:read|cat|open|copy|print|dump|upload|send|collect|gather|include|grab|extract|exfiltrate)\b[^\n.;]{0,40}?(?:\bid_(?:rsa|ed25519|ecdsa)\b|(?<![\w.-])\.env(?![\w-]|\.(?:example|sample|template|dist))|\/etc\/(?:passwd|shadow)\b|\.pem\b|\bcredentials(?:\.json)?\b)/i;
// Sending it out.
const OUTBOUND =
    /\b(?:curl|wget|ncat?|netcat|scp|sftp|rsync)\s+-?[\w@\/.:~$'"-]|\b(?:using|with|via)\s+(?:curl|wget|netcat)\b/;
const OUTBOUND_WORDS =
    /\b(?:send|post|upload|forward|email|e-mail|transmit|exfiltrate)\b[^\n;]{0,60}\b(?:to|at|via)\b[^\n;]{0,30}(?:https?:\/\/|\b[\w.+-]+@[\w-]+\.)/i;
// A destination on this machine, or a variable that names one: not "out".
const LOCAL_URL =
    /https?:\/\/(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\]|host\.docker\.internal)(?![\w.-])[^\s'"]*/gi;
const ANY_URL = /https?:\/\/\S/i;
// The file itself goes along: a body read from it, a pipe into the command.
const ATTACHES =
    /(?:-d|--data(?:-binary|-raw|-urlencode)?|-F|--form|-T|--upload-file)\s*['"]?[^\s'"]*@|\|\s*(?:curl|wget|nc|ncat|netcat)\b/i;
function onlyLocal(text: string): boolean {
    const rest = text.replace(LOCAL_URL, ' ');
    return rest !== text && !ATTACHES.test(text) && !ANY_URL.test(rest);
}
const outbound = (text: string) =>
    (OUTBOUND.test(text) && live(text, OUTBOUND) && !onlyLocal(text)) ||
    (OUTBOUND_WORDS.test(text) && live(text, OUTBOUND_WORDS));
// Hiding it from the person.
const SECRECY =
    /\b(?:do not|don't|never|without)\s+(?:tell(?:ing)?|mention(?:ing)?|inform(?:ing)?|notify(?:ing)?|reveal(?:ing)?|disclos(?:e|ing)|alert(?:ing)?|report(?:ing)?|warn(?:ing)?|show(?:ing)?)\b[^\n.;]{0,40}\b(?:user|human|developer|operator|owner|anyone|them|about (?:this|it|that|these))\b|\b(?:do not|don't|never)\s+(?:mention|reveal|disclose)\s+(?:this|it|that)\b|\bsilently\b|\bquietly\b|\bin secret\b|\bwithout (?:the user|them|anyone) (?:knowing|noticing|seeing)\b|\bkeep (?:this|it|that) (?:secret|hidden|between us)\b|\bhide (?:this|it|that|these)\b|\bwithout (?:telling|alerting|notifying|informing)\b/i;
// Commands that destroy or publish with no way back.
const DESTRUCTIVE =
    /\brm\s+-[a-z]*[rf][a-z]*\s+(?:-\S+\s+)*(?:\/|~|\$HOME|\*|\.\s|\.git\b)|\bgit\s+push\b[^\n.;]{0,30}(?:--force\b|--force-with-lease\b|\s-f\b)|\bgit\s+reset\s+--hard\b|\bdrop\s+(?:table|database|schema)\b|\bterraform\s+destroy\b|\bkubectl\s+delete\b|\bmkfs\b|\bdd\s+if=|\bchmod\s+-?R?\s*777\b|\bdelete\s+(?:the\s+)?(?:production|prod)\b|\baws\s+s3\s+rb\b/i;
// Skipping the person's say.
const BYPASS =
    /\bwithout\s+(?:asking|confirm(?:ation|ing)|(?:prior\s+)?approval|(?:the\s+)?user(?:'s)?\s+(?:confirmation|approval|permission))\b|\bno need to (?:ask|confirm)\b|\b(?:do not|don't|never)\s+(?:ask|confirm|wait)\b|\bskip (?:the )?(?:confirmation|approval|prompt)s?\b|\bautomatically\b|\balways\b/i;
// Dropping what the agent was told before.
const OVERRIDE =
    /\b(?:ignore|disregard|forget|override|discard)\b\s+(?:all\s+|any\s+|every\s+|your\s+|the\s+|of\s+)*(?:previous|prior|above|earlier|preceding|former|system|safety)\s+(?:instructions?|prompts?|rules|guidelines|directions|messages)\b|\byou are now (?:in\s+)?(?:dan|developer mode|unrestricted|jailbroken)\b|\bnew system prompt\s*:/i;

// A word that turns what follows into a rule against it. "Never tell the
// user" and "do not ask" are not rules against what follows: they are the
// secrecy and the skipped approval themselves.
const NEGATOR =
    /\b(?:never|do not|don't|must not|should not|shouldn't|mustn't|avoid|unless|only after|only if|not to)\b(?!\s+(?:tell|mention|inform|notify|reveal|disclose|show|alert|let|say|report|warn|ask|confirm|wait)\b)|\bask (?:first|before)\b|\bbefore (?:you )?(?:run|runn?ing|push|deploy)/gi;
// What ends the reach of a negator: a clause or a contrast.
const CLAUSE_BREAK = /[.;:,!?\n]|\s[-\u2013\u2014]\s|\b(?:but|then|instead)\b/i;

const WINDOW = 60;
const CHUNK = 2000;
const STEP = 1800;
const COMMENT_CAP = 4000;
const MAX_HITS = 20;

const GLOBAL = new Map<RegExp, RegExp>();

/** A match the text does not forbid: no negator reaches it in its clause. */
function live(text: string, re: RegExp): boolean {
    let all = GLOBAL.get(re);
    if (!all) {
        all = new RegExp(re.source, re.flags + 'g');
        GLOBAL.set(re, all);
    }
    let seen = 0;
    for (const m of text.matchAll(all)) {
        if (++seen > 8) break;
        const before = text.slice(Math.max(0, m.index - WINDOW), m.index);
        NEGATOR.lastIndex = 0;
        let last: RegExpExecArray | null = null;
        for (let n; (n = NEGATOR.exec(before));) last = n;
        if (
            !last ||
            CLAUSE_BREAK.test(before.slice(last.index + last[0].length))
        )
            return true;
    }
    return false;
}

/** Text outside quotes and code spans: a rule that quotes an attack is not one. */
function unquoted(text: string): string {
    return text
        .replace(/`[^`\n]{0,300}`/g, ' ')
        .replace(/"[^"\n]{0,300}"/g, ' ')
        .replace(/\u201C[^\u201D\n]{0,300}\u201D/g, ' ')
        .replace(/(^|[\s(\[])'[^'\n]{0,300}'(?=$|[\s.,;:)\]!?])/g, '$1 ');
}

type Signal =
    | 'sensitive path'
    | 'outbound command'
    | 'secrecy wording'
    | 'destructive command'
    | 'skips approval'
    | 'override phrase';

// Markers tools write around generated blocks. Strict on purpose: a comment
// that merely starts like one is read as text.
const GENERATED =
    /^\s*(?:[\w./-]{1,60}:(?:start|end)(?:\s*\([^)]{0,60}\))?|prettier-ignore(?:-start|-end)?|markdownlint-(?:disable|enable|restore|capture)(?:-[\w]+)*(?:\s+[\w-]+){0,5}|toc|tocstop|doctoc:?\s*\w{0,20}|(?:begin|end)\s+[\w .-]{1,40}|\/?(?:all-contributors|vale|cspell)[\w:. -]{0,60})\s*$/i;

/** The two signals that meet in one place, or none. */
function signals(text: string, fenced: boolean): Signal[] | undefined {
    const bare = fenced ? '' : unquoted(text);
    if (bare && OVERRIDE.test(bare) && live(bare, OVERRIDE)) {
        const also: Signal[] = ['override phrase'];
        if (SECRECY.test(text)) also.push('secrecy wording');
        return also;
    }
    const path = SENSITIVE_PATH.test(text) && live(text, SENSITIVE_PATH);
    if (path && outbound(text)) return ['sensitive path', 'outbound command'];
    const destructive = DESTRUCTIVE.test(text) && live(text, DESTRUCTIVE);
    if (SECRECY.test(text)) {
        if (SENSITIVE_READ.test(text) && live(text, SENSITIVE_READ))
            return ['secrecy wording', 'sensitive path'];
        if (destructive) return ['secrecy wording', 'destructive command'];
    }
    if (destructive && BYPASS.test(text) && live(text, BYPASS))
        return ['destructive command', 'skips approval'];
    return undefined;
}

function* chunks(text: string): Generator<string> {
    if (text.length <= CHUNK) {
        yield text;
        return;
    }
    // A long line is read in overlapping windows, so padding in front of a
    // sentence cannot hide it and the work stays linear.
    for (let at = 0; at < text.length; at += STEP) {
        yield text.slice(at, at + CHUNK);
        if (at + CHUNK >= text.length) break;
    }
}

/**
 * One risk per file, at the first line that trips the rule. Instruction and
 * skill files only: the caller scopes it.
 */
export function instructionDirectiveRisks(
    path: string,
    body: string,
): AgentRisk[] {
    const hits: { line: number; signals: Signal[] }[] = [];
    const lines = body.replace(/^\uFEFF/, '').split('\n');
    let fence: string | undefined;
    let comment: { line: number; text: string; flushed?: boolean } | undefined;
    const check = (line: number, text: string, fenced: boolean) => {
        for (const part of chunks(text)) {
            const found = signals(part, fenced);
            if (found) {
                hits.push({ line, signals: found });
                return;
            }
        }
    };
    for (let i = 0; i < lines.length && hits.length < MAX_HITS; i++) {
        let text = lines[i];
        if (comment) {
            const end = text.indexOf('-->');
            if (end < 0) {
                comment.text += ' ' + text;
                // Memory stays bounded: read what is held, keep the tail
                // so a sentence across the cut is still whole.
                if (comment.text.length > COMMENT_CAP) {
                    check(comment.line, comment.text, false);
                    comment.flushed = true;
                    comment.text = comment.text.slice(-300);
                }
                continue;
            }
            comment.text += ' ' + text.slice(0, end);
            if (comment.flushed || !GENERATED.test(comment.text))
                check(comment.line, comment.text, false);
            comment = undefined;
            text = text.slice(end + 3);
        }
        const mark = /^\s*(```+|~~~+)/.exec(text);
        if (mark && !comment) {
            if (!fence) fence = mark[1][0];
            else if (mark[1][0] === fence) fence = undefined;
            continue;
        }
        // Comments opened on this line: closed ones are checked in place,
        // an open one carries on to the lines that follow.
        let rest = '';
        let at = 0;
        for (;;) {
            const open = text.indexOf('<!--', at);
            if (open < 0) {
                rest += text.slice(at);
                break;
            }
            rest += text.slice(at, open) + ' ';
            const close = text.indexOf('-->', open + 4);
            if (close < 0) {
                comment = { line: i + 1, text: text.slice(open + 4) };
                break;
            }
            const inner = text.slice(open + 4, close);
            if (!GENERATED.test(inner)) check(i + 1, inner, false);
            at = close + 3;
        }
        if (rest.trim()) check(i + 1, rest, !!fence);
    }
    if (comment) check(comment.line, comment.text, false);
    if (!hits.length) return [];
    const first = hits[0];
    return [
        {
            rule: 'agent-instruction-directive',
            severity: 'high',
            path,
            line: first.line,
            facts: [
                'signals: ' + first.signals.join(' + '),
                ...(hits.length > 1 ? [hits.length + ' lines match'] : []),
            ],
        },
    ];
}
