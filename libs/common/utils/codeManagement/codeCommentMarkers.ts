const KODY_CODE_REVIEW_COMPLETED_MARKER = '## Code Review Completed! 🔥';
const KODY_CODE_REVIEW_COMPLETED_MARKER_ENCODED =
    '## Code Review Completed! ud83dudd25'; // Azure encoded emoji
const KODY_CRITICAL_ISSUE_COMMENT_MARKER = '# Found critical issues please';
const KODY_START_COMMAND_MARKER = '@kody start';

export {
    KODY_CODE_REVIEW_COMPLETED_MARKER,
    KODY_CRITICAL_ISSUE_COMMENT_MARKER,
    KODY_START_COMMAND_MARKER,
};

const EXACT_MARKERS = [
    KODY_CODE_REVIEW_COMPLETED_MARKER,
    KODY_CODE_REVIEW_COMPLETED_MARKER_ENCODED,
    KODY_CRITICAL_ISSUE_COMMENT_MARKER,
] as const;

/**
 * Pattern-based markers to exclude (supports variations)
 * Each pattern can match multiple variations of the same command
 */
const PATTERN_MARKERS = [
    /@?kody\s+(start(-review)?|review)\b|start-review/i,
    // The `@kody runtime` command itself, anchored: a human thread that only
    // mentions "Kody Runtime" stays in what the review reads.
    /^\s*@kody\s+runtime(?=\s|$)/i,
    // The Kody Runtime's own comments and replies (`<!-- kody-runtime:comment -->`,
    // `<!-- kody-runtime:comment env=… -->`, `<!-- kody-runtime:skipped:… -->`).
    /<!--\s*kody-runtime:/i,
] as const;

/**
 * Check if a comment contains any Kody marker (exact match or pattern)
 */
export const hasKodyMarker = (text: string | undefined | null): boolean => {
    if (!text) return false;

    const hasExactMatch = EXACT_MARKERS.some((marker) => text.includes(marker));
    if (hasExactMatch) return true;

    const hasPatternMatch = PATTERN_MARKERS.some((pattern) =>
        pattern.test(text),
    );

    return hasPatternMatch;
};

/** Default bot username used when no custom username is configured */
const DEFAULT_BOT_USERNAME = 'kody';

/**
 * Escape special regex characters in a string to use it in a RegExp literal.
 */
function escapeRegex(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Patterns for webhook comment command detection
 * Uses (?=\s|$) lookahead to ensure command ends with whitespace or end of string
 * This prevents matching "review-code" as a review command
 */
export const KODY_REVIEW_COMMAND_PATTERN =
    /^\s*@kody\s+(start-review|review)(?=\s|$)/i;
export const KODY_REVIEW_MARKER_PATTERN = /<!--\s*kody-codereview\s*-->/i;
export const KODY_MENTION_NON_REVIEW_PATTERN =
    /^\s*@kody\b(?!\s+(start-review|review)(?=\s|$))/i;

/**
 * Kody Proof on-demand trigger (`@kody proof`, with `@kody runtime` kept as an
 * alias). Not a review command: the GitHub handler hands it to the Runtime
 * trigger, which checks who asked and starts a Run when the repository is in an
 * environment. Anywhere else it stays what it was before: a chat mention.
 */
export const KODY_RUNTIME_COMMAND_PATTERN =
    /^\s*@kody\s+(?:proof|runtime)(?=\s|$)/i;

/**
 * `@kody proof --all`: the Proof Run and a Proof Flows run (the repository's e2e suite, in its own lifecycle with its own
 * check) on the same PR, started together and never tied to each other. Plain `@kody proof` runs the Proof agent only.
 */
export const KODY_RUNTIME_ALL_COMMAND_PATTERN =
    /^\s*@kody\s+(?:proof|runtime)(?=\s)[ \t]+[^\n]*?(?<![\w-])--all(?![\w-])/i;

export const isRuntimeAllCommand = (text: string | undefined | null): boolean => !!text && KODY_RUNTIME_ALL_COMMAND_PATTERN.test(text);

const KODY_RUNTIME_COMMAND_LINE_PATTERN = /^\s*@kody\s+(?:proof|runtime)(?=\s|$)([^\n]*)/i;
const RUNTIME_ENVIRONMENT_NAME_TOKEN = /^[\w.-]{1,128}$/;
/** At most this many environments a comment names: more is a sentence, not a list of names. */
export const RUNTIME_COMMAND_MAX_ENVIRONMENTS = 8;

/**
 * `@kody proof legacy mobile`: the environments of the repository the comment names, on the command's own line, lower
 * case. Flags (`--all`) are not names; a name with spaces is written with dashes (runtimeEnvironmentNameKey). Absent
 * when it names none: the PR's changes choose the environments (each environment's scope).
 */
export const runtimeCommandEnvironments = (text: string | undefined | null): string[] | undefined => {
    const line = text ? KODY_RUNTIME_COMMAND_LINE_PATTERN.exec(text)?.[1] : undefined;
    if (!line) return undefined;
    const tokens = line.trim().split(/[\s,]+/).filter((t) => t && !t.startsWith('-'));
    if (!tokens.length || tokens.length > RUNTIME_COMMAND_MAX_ENVIRONMENTS || !tokens.every((t) => RUNTIME_ENVIRONMENT_NAME_TOKEN.test(t))) return undefined;
    return [...new Set(tokens.map((t) => t.toLowerCase()))];
};

/** What a `@kody proof` comment asks beyond the Proof Run: Proof Flows (`--all`) and the environments it names. */
export const runtimeCommandOptions = (text: string | undefined | null): { flows?: true; environments?: string[] } => {
    const environments = runtimeCommandEnvironments(text);
    return { ...(isRuntimeAllCommand(text) ? { flows: true as const } : {}), ...(environments ? { environments } : {}) };
};

/** How a comment writes an environment's name: lower case, spaces as dashes ("Self hosted" is `self-hosted`). */
export const runtimeEnvironmentNameKey = (name: string): string => name.trim().toLowerCase().replace(/\s+/g, '-');

export const isRuntimeCommand = (text: string | undefined | null): boolean => {
    if (!text) return false;
    return KODY_RUNTIME_COMMAND_PATTERN.test(text);
};

/**
 * Force re-review flag. Customers add `--force` to bypass the "no new
 * commits / already reviewed" guard so they can re-run a review after fixing
 * whatever made the previous run fail (e.g. topping up BYOK credits). Like
 * `--heavy`, it can sit anywhere on the command's first line. Telemetry
 * distinguishes it from the regular command via the `command-force` origin
 * set by each provider's webhook handler.
 */
export const KODY_FORCE_REVIEW_COMMAND_PATTERN =
    /^\s*@kody\s+(?:start-review|review)\b[ \t]+[^\n]*?(?<![\w-])--?force(?![\w-])/i;

/**
 * Heavy-mode flag. Customers append `--heavy` to a review command to run the
 * M3 lenses next to the generalist — higher recall, at the cost of more model
 * calls — whatever review mode is set in settings. Can be combined with a focus
 * directive and with `--force`, in any order.
 *
 * A dash is required (like `--force`): a bare `heavy` is treated as directive
 * text, not the flag, to avoid mis-firing on focus phrases (e.g.
 * `@kody review heavy checkout path`).
 */
export const KODY_HEAVY_REVIEW_COMMAND_PATTERN =
    /^\s*@kody\s+(?:start-review|review)\b[ \t]+[^\n]*?(?<![\w-])--?heavy(?![\w-])/i;

/**
 * Balanced-mode flag: `--balanced` runs a balanced review (the generalist
 * alone) on a repository set to Heavy. Same rules as `--heavy`.
 */
export const KODY_BALANCED_REVIEW_COMMAND_PATTERN =
    /^\s*@kody\s+(?:start-review|review)\b[ \t]+[^\n]*?(?<![\w-])--?balanced(?![\w-])/i;

/**
 * Ultra-mode flag: `--ultra` runs the heavy review on the org's three Ultra
 * models and merges them. Same rules as `--heavy`.
 */
export const KODY_ULTRA_REVIEW_COMMAND_PATTERN =
    /^\s*@kody\s+(?:start-review|review)\b[ \t]+[^\n]*?(?<![\w-])--?ultra(?![\w-])/i;

/**
 * Build a review command regex for a given bot username.
 * Falls back to DEFAULT_BOT_USERNAME when botUsername is empty/undefined.
 */
function buildReviewCommandPattern(botUsername?: string | null): RegExp {
    const name = escapeRegex(botUsername || DEFAULT_BOT_USERNAME);
    return new RegExp(`^\\s*@${name}\\s+(start-review|review)(?=\\s|$)`, 'i');
}

/**
 * Build a force-review command regex for a given bot username.
 */
function buildForceReviewCommandPattern(botUsername?: string | null): RegExp {
    const name = escapeRegex(botUsername || DEFAULT_BOT_USERNAME);
    return new RegExp(
        `^\\s*@${name}\\s+(?:start-review|review)\\b[ \\t]+[^\\n]*?(?<![\\w-])--?force(?![\\w-])`,
        'i',
    );
}

/**
 * Build a review-mode flag (`heavy` / `balanced`) command regex for a given
 * bot username.
 */
function buildReviewModeCommandPattern(
    flag: 'heavy' | 'balanced' | 'ultra',
    botUsername?: string | null,
): RegExp {
    const name = escapeRegex(botUsername || DEFAULT_BOT_USERNAME);
    return new RegExp(
        `^\\s*@${name}\\s+(?:start-review|review)\\b[ \\t]+[^\\n]*?(?<![\\w-])--?${flag}(?![\\w-])`,
        'i',
    );
}

/**
 * Build a review command head regex for a given bot username.
 */
function buildReviewCommandHeadPattern(botUsername?: string | null): RegExp {
    const name = escapeRegex(botUsername || DEFAULT_BOT_USERNAME);
    return new RegExp(
        `^\\s*@${name}\\s+(?:start-review|review)\\b[ \\t]*(?:(?:--?force|--?heavy|--?balanced|--?ultra)(?![\\w-])[ \\t]*)*`,
        'i',
    );
}

/**
 * Build a non-review mention regex for a given bot username.
 */
function buildMentionNonReviewPattern(botUsername?: string | null): RegExp {
    const name = escapeRegex(botUsername || DEFAULT_BOT_USERNAME);
    return new RegExp(
        `^\\s*@${name}\\b(?!\\s+(start-review|review)(?=\\s|$))`,
        'i',
    );
}

/**
 * Check if the review command carries the heavy flag (`@kody review --heavy`).
 * Subset of isReviewCommand. Callers set `heavy: true` on the review context so
 * the finder runs the M3 lenses.
 */
export const isHeavyReviewCommand = (
    text: string | undefined | null,
    botUsername?: string | null,
): boolean => {
    if (!text) return false;
    if (KODY_HEAVY_REVIEW_COMMAND_PATTERN.test(text)) return true;
    if (
        botUsername &&
        buildReviewModeCommandPattern('heavy', botUsername).test(text)
    )
        return true;
    return false;
};

/**
 * Check if the review command carries the balanced flag
 * (`@kody review --balanced`).
 */
export const isBalancedReviewCommand = (
    text: string | undefined | null,
    botUsername?: string | null,
): boolean => {
    if (!text) return false;
    if (KODY_BALANCED_REVIEW_COMMAND_PATTERN.test(text)) return true;
    if (
        botUsername &&
        buildReviewModeCommandPattern('balanced', botUsername).test(text)
    )
        return true;
    return false;
};

/**
 * Check if the review command carries the ultra flag (`@kody review --ultra`).
 */
export const isUltraReviewCommand = (
    text: string | undefined | null,
    botUsername?: string | null,
): boolean => {
    if (!text) return false;
    if (KODY_ULTRA_REVIEW_COMMAND_PATTERN.test(text)) return true;
    if (
        botUsername &&
        buildReviewModeCommandPattern('ultra', botUsername).test(text)
    )
        return true;
    return false;
};

/**
 * The review mode a command asks for, over the one set in settings: `ultra`
 * when it carries `--ultra` (it wins over the others), `heavy` for `--heavy`
 * (it wins over `--balanced`), `balanced` for `--balanced`, none otherwise.
 */
export const requestedReviewModeOf = (
    text: string | undefined | null,
    botUsername?: string | null,
): 'ultra' | 'heavy' | 'balanced' | undefined => {
    if (isUltraReviewCommand(text, botUsername)) return 'ultra';
    if (isHeavyReviewCommand(text, botUsername)) return 'heavy';
    if (isBalancedReviewCommand(text, botUsername)) return 'balanced';
    return undefined;
};

/**
 * Check if comment is a review command (@kody start-review or @kody review).
 * Accepts an optional trailing flag like `--force`, so this still returns
 * true for force runs — callers that need to distinguish use
 * isForceReviewCommand().
 *
 * @param botUsername Optional custom bot username. When provided, also matches
 *                   `@<botUsername> review` in addition to `@kody review`.
 */
export const isReviewCommand = (
    text: string | undefined | null,
    botUsername?: string | null,
): boolean => {
    if (!text) return false;
    if (KODY_REVIEW_COMMAND_PATTERN.test(text)) return true;
    if (botUsername && buildReviewCommandPattern(botUsername).test(text))
        return true;
    return false;
};

/**
 * Check if the review command carries the force flag (`@kody review --force`).
 * Subset of isReviewCommand — when this returns true, isReviewCommand is
 * already true. Callers use this to decide whether to record telemetry as
 * `command-force` and to bypass the re-review guard.
 */
export const isForceReviewCommand = (
    text: string | undefined | null,
    botUsername?: string | null,
): boolean => {
    if (!text) return false;
    if (KODY_FORCE_REVIEW_COMMAND_PATTERN.test(text)) return true;
    if (botUsername && buildForceReviewCommandPattern(botUsername).test(text))
        return true;
    return false;
};

/**
 * Captures the command head (`@kody review` / `@kody start-review`) plus an
 * optional `--force` flag, so the remaining text on the command can be read as
 * a free-text steering directive (e.g. `@kody review focus on the auth logic`).
 */
const KODY_REVIEW_COMMAND_HEAD_PATTERN =
    /^\s*@kody\s+(?:start-review|review)\b[ \t]*(?:(?:--?force|--?heavy|--?balanced|--?ultra)(?![\w-])[ \t]*)*/i;

/** Hard cap so a pasted wall of text can't blow up the prompt. */
const MAX_REVIEW_DIRECTIVE_LENGTH = 500;

/**
 * The directive is UNTRUSTED text (anyone who can comment can supply it) and it
 * gets rendered inside a `<ReviewFocus>` block in the finder prompt. Strip the
 * characters it could use to break out of that block — primarily the angle
 * brackets that could forge a `</ReviewFocus>` close tag or a fake `<section>` —
 * plus control characters, and collapse whitespace. This is structural
 * defense-in-depth, not a full prompt-injection defense: the directive is also
 * framed as a low-trust hint that only prioritizes (never suppresses/approves)
 * and is injected ONLY into the finder prompt, not the verify/summary passes.
 * Backticks and ordinary punctuation are kept so a legit focus like
 * "the `topCodes` sort" survives.
 */
const sanitizeReviewDirective = (raw: string): string =>
    raw
        // eslint-disable-next-line no-control-regex
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/[<>]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

/**
 * Sanitize + length-cap an already-extracted directive string. Shared by the
 * PR-comment path (parseReviewDirective) and the CLI path (`--focus`), so every
 * surface that feeds a steering directive into the finder applies the same
 * structural prompt-injection hardening. Returns undefined when empty.
 */
export const normalizeReviewDirective = (
    raw: string | undefined | null,
): string | undefined => {
    if (!raw) return undefined;
    const clean = sanitizeReviewDirective(String(raw)).slice(
        0,
        MAX_REVIEW_DIRECTIVE_LENGTH,
    );
    return clean || undefined;
};

/**
 * Extract the free-text steering directive a user appended to a review command
 * (`@kody review <directive>`). Returns the sanitized directive, or undefined
 * when the comment is not a review command or carries no extra text (the common
 * `@kody review` / `@kody review --force` case). Only the first line after the
 * command is used; the `--force` flag and surrounding quotes are stripped; the
 * text is sanitized (see sanitizeReviewDirective) and length-capped. Steers what
 * the finder focuses on; it never filters — clear issues elsewhere are still
 * reported.
 */
export const parseReviewDirective = (
    text: string | undefined | null,
    botUsername?: string | null,
): string | undefined => {
    if (!text) return undefined;
    if (!isReviewCommand(text, botUsername)) return undefined;

    // Try the hardcoded @kody pattern first, then the custom bot pattern
    const head =
        text.match(KODY_REVIEW_COMMAND_HEAD_PATTERN) ||
        (botUsername
            ? text.match(buildReviewCommandHeadPattern(botUsername))
            : null);
    if (!head) return undefined;

    return normalizeReviewDirective(
        text
            .slice(head[0].length)
            .split(/\r?\n/)[0]
            .trim()
            .replace(/^["'`]+|["'`]+$/g, '')
            // Drop `--heavy`/`--balanced`/`--force` flags left ANYWHERE in the directive.
            // The head pattern only eats LEADING flags, so a flag placed after
            // (or between) the focus text — `@kody review auth --heavy` — would
            // otherwise pollute the <ReviewFocus> hint. A flag no word character or dash
            // touches keeps "forced", "--force-push" and "well-balanced" intact; the global flag handles
            // multiple flags in any order. Whitespace is collapsed downstream.
            .replace(
                /\s*(?<![\w-])--?(?:heavy|balanced|ultra|force)(?![\w-])/gi,
                '',
            ),
    );
};

/**
 * Check if comment has the kody-codereview HTML marker
 */
export const hasReviewMarker = (text: string | undefined | null): boolean => {
    if (!text) return false;
    return KODY_REVIEW_MARKER_PATTERN.test(text);
};

/** GitLab's multi-line quote fence: `>>>` alone on a line. */
const QUOTE_FENCE = /^ {0,3}(>{3,})[ \t]*$/;

/** A `>` quote line; four spaces of indent make it code instead. */
const QUOTE_LINE = /^ {0,3}>/;

const QUOTE_MARKERS = /^(?: {0,3}>[ \t]?)+/;

/** Blank as markdown sees it: a non-breaking space is text. */
const BLANK = /^[ \t]*$/;

/** A heading, code fence, rule or HTML block: it ends a paragraph and is not one. */
const NOT_PARAGRAPH =
    /^(?:#{1,6}(?:\s|$)|```|~~~|([-*_])(?:\s*\1){2,}\s*$|<(?:!--|\?|![A-Za-z]|!\[CDATA\[|(?:script|pre|style|textarea)(?:\s|>|$)|\/?(?:address|article|aside|blockquote|details|dialog|div|dl|dt|dd|fieldset|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|section|summary|table|tbody|td|th|thead|tr|ul)(?:\s|\/?>|$)))/i;

/** A list item, empty or not: it ends a paragraph above it. */
const LIST_ITEM = /^(?:[-*+]|\d{1,9}[.)])(?:\s|$)/;

const EMPTY_LIST_ITEM = /^(?:[-*+]|\d{1,9}[.)])$/;

const LIST_ITEM_START = /^( {0,3}(?:[-*+]|\d{1,9}[.)]))([ \t]*)/;

/** A code fence: the lines up to its closing fence are code. */
const CODE_FENCE = /^(`{3,}|~{3,})(.*)$/;

/** `===` under a paragraph turns it into a heading. */
const SETEXT_UNDERLINE = /^=+[ \t]*$/;

/**
 * A table's `|---|---|` row: the paragraph above it becomes the header.
 * Read on a trimmed line; no two whitespace runs touch, so it stays linear.
 */
const TABLE_DELIMITER =
    /^(?=.*\|)\|?[ \t]*:?-+:?(?:[ \t]*\|[ \t]*:?-+:?)*(?:[ \t]*\|)?$/;

/** The cells of a table row: `| a | b |` and `a | b` both hold two. */
const tableCells = (row: string): number =>
    row
        .trim()
        .replace(/^\|/, '')
        .replace(/(?<!\\)\|$/, '')
        .split(/(?<!\\)\|/).length;

/**
 * The comment without the quotes it opens with. GitHub's "Quote reply" puts
 * the quoted text first and the `@kody` mention after it. A quote ends where
 * the rendered one does, so a mention shown inside it does not count.
 */
export const withoutLeadingQuote = (text: string): string => {
    const lines = text.split(/\r?\n/);
    let start = 0;
    while (start < lines.length) {
        const line = lines[start];
        if (BLANK.test(line)) {
            start++;
        } else if (QUOTE_FENCE.test(line)) {
            const close = quoteFenceClose(lines, start);
            if (close === -1) return '';
            start = close + 1;
        } else if (QUOTE_LINE.test(line)) {
            start = quoteBlockEnd(lines, start);
        } else {
            break;
        }
    }
    return start ? lines.slice(start).join('\n') : text;
};

/**
 * The line that closes the `>>>` fence opened at `open`, or -1 when it is
 * never closed. A fence closes on one at least as long; a shorter one opens
 * a quote nested inside.
 */
function quoteFenceClose(lines: string[], open: number): number {
    const sizes: number[] = [];
    for (let i = open; i < lines.length; i++) {
        const fence = lines[i].match(QUOTE_FENCE);
        if (!fence) continue;
        const size = fence[1].length;
        if (sizes.length && size >= sizes[sizes.length - 1]) {
            while (sizes.length && size >= sizes[sizes.length - 1]) {
                sizes.pop();
            }
            if (!sizes.length) return i;
        } else {
            sizes.push(size);
        }
    }
    return -1;
}

/**
 * The first line after the `>` quote that starts at `first`. A plain line
 * typed right under quoted paragraph text is shown inside the quote; a blank
 * line, or one that starts a heading, list, code or HTML block, ends it.
 */
function quoteBlockEnd(lines: string[], first: number): number {
    // Paragraph text is open, so a plain line below continues it.
    let paragraph = false;
    // It sits right in this quote, not in a list or a deeper quote: only
    // then can a `===` or `|---|` row below reshape it.
    let ownParagraph = false;
    let depth = 0;
    // Indent that puts a line inside the last list item, 0 with no list.
    let listIndent = 0;
    let emptyItem = false;
    let table = false;
    let codeFence = '';
    let i = first;
    for (; i < lines.length; i++) {
        const line = lines[i];
        if (!QUOTE_LINE.test(line)) {
            const text = line.trim();
            const interrupts =
                /^ {0,3}\S/.test(line) &&
                (NOT_PARAGRAPH.test(text) || LIST_ITEM.test(text));
            if (!paragraph || BLANK.test(line) || interrupts) break;
            continue;
        }
        const markers = line.match(QUOTE_MARKERS)![0];
        const lineDepth = markers.split('>').length - 1;
        const quoted = line.slice(markers.length);
        const content = quoted.trim();
        const indent = quoted.match(/^ */)![0].length;
        const inList = listIndent > 0 && indent >= listIndent;
        const plainText =
            !NOT_PARAGRAPH.test(content) && !LIST_ITEM.test(content);
        const reshapes = paragraph && ownParagraph && lineDepth === depth;
        const fence = content.match(CODE_FENCE);
        const previous = lines[i - 1]?.replace(QUOTE_MARKERS, '').trim() ?? '';
        let lazy = false;
        if (codeFence) {
            if (
                fence &&
                fence[1][0] === codeFence[0] &&
                fence[1].length >= codeFence.length &&
                !fence[2].trim()
            ) {
                codeFence = '';
            }
            paragraph = false;
        } else if (BLANK.test(quoted)) {
            paragraph = false;
            table = false;
            if (emptyItem) listIndent = 0;
        } else if (
            !paragraph &&
            (inList ? indent >= listIndent + 4 : /^(?: {4}|\t)/.test(quoted))
        ) {
            paragraph = false;
        } else if (fence) {
            codeFence = fence[1];
            paragraph = false;
        } else if (table && plainText && lineDepth === depth) {
            paragraph = false;
        } else if (
            reshapes &&
            TABLE_DELIMITER.test(content) &&
            tableCells(content) === tableCells(previous)
        ) {
            table = true;
            paragraph = false;
        } else if (reshapes && SETEXT_UNDERLINE.test(content)) {
            paragraph = false;
        } else if (paragraph && plainText && lineDepth <= depth) {
            // Lazy or continued text of the open paragraph.
            lazy = lineDepth !== depth;
        } else {
            table = false;
            const item = quoted.match(LIST_ITEM_START);
            if (item) {
                listIndent =
                    item[1].length +
                    Math.max(1, item[2].length > 4 ? 1 : item[2].length);
            } else if (!inList) {
                listIndent = 0;
            }
            paragraph =
                !NOT_PARAGRAPH.test(content) && !EMPTY_LIST_ITEM.test(content);
            ownParagraph = paragraph && !item && !inList;
            emptyItem = !!item && EMPTY_LIST_ITEM.test(content);
        }
        if (!lazy) depth = lineDepth;
    }
    return i;
}

/**
 * Check if comment mentions @kody but is NOT a review command
 */
export const isKodyMentionNonReview = (
    rawText: string | undefined | null,
    botUsername?: string | null,
): boolean => {
    if (!rawText) return false;
    const text = withoutLeadingQuote(rawText);
    if (KODY_MENTION_NON_REVIEW_PATTERN.test(text)) return true;
    if (botUsername && buildMentionNonReviewPattern(botUsername).test(text))
        return true;
    return false;
};

/** Reserved `-v` targets that are not custom agents. */
const RESERVED_VALIDATION_TARGETS = new Set(['business-logic']);

/**
 * The custom agent slug in `@kody -v <slug>` (#2172), or undefined when the
 * comment is not that command or names a built-in validation such as
 * `business-logic`. Only the first line counts.
 */
export const parseCustomAgentCommand = (
    text: string | undefined | null,
    botUsername?: string | null,
): string | undefined => {
    if (!text) return undefined;
    const firstLine = text.trim().split(/\r?\n/)[0];
    const names = [DEFAULT_BOT_USERNAME, botUsername]
        .filter((name): name is string => !!name)
        .map(escapeRegex)
        .join('|');
    const match = firstLine.match(
        new RegExp(`^@(?:${names})\\s+-v\\s+([a-z0-9][a-z0-9-]*)\\s*$`, 'i'),
    );
    if (!match) return undefined;
    const slug = match[1].toLowerCase();
    return RESERVED_VALIDATION_TARGETS.has(slug) ? undefined : slug;
};
