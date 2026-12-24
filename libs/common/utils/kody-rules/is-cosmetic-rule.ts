import type { IKodyRule } from '@libs/kodyRules/domain/interfaces/kodyRules.interface';

/**
 * Formatting rules a linter/formatter owns. Compiling these into a detector is
 * a bad trade even when the regex is perfect: the hit is cosmetic, so its value
 * is near zero, while its cost — a review comment on someone's PR — is the
 * same as any other comment. Issue #1831 measured one such rule ("Ruby does not
 * require semicolons") producing 614 comments over 40 real PRs with not one
 * true violation among them.
 *
 * The compiler prompt asks the model to decline these itself; this list is the
 * deterministic backstop, because "is this cosmetic?" is exactly the kind of
 * judgment a weak BYOK model gets wrong, and the whole T0 safety argument rests
 * on the gate not trusting the model.
 */
const FORMATTING_DIRECTIVE =
    /^(?:(?:always|never|do not|don't)\s+)?(?:use|avoid|prefer|require|omit|remove|trim|leave|keep|enforce|write|limit|no)\s+/i;

// Only general-purpose languages: in SQL, shell or a header a semicolon or
// quote can carry meaning ('x' is a literal and "x" an identifier in SQL), so
// "Avoid semicolons in SQL" or "Use single quotes in SQL strings" stays with
// the model.
const LANGUAGE =
    '(?:ruby|python|javascript|typescript|jsx|tsx|java|kotlin|go|rust|php|c#|c\\+\\+|swift|scala|elixir|dart)';

// The same languages by file extension, so ".sql" or ".sh" stays with the
// model too. No ".h": C headers are shared with C, which is not listed.
const EXTENSION =
    '\\.(?:rb|py|[cm]?js|[cm]?ts|jsx|tsx|java|kts?|go|rs|php|cs|cpp|cc|cxx|hpp|swift|scala|exs?|dart)';

// "in Ruby", "in JSX", "in TypeScript files", "in .rb files": where a
// formatting rule applies, not what it is about. The lookbehind starts a
// match only at the first space of a run, keeping the scan linear.
const LANGUAGE_QUALIFIER = new RegExp(
    `(?<!\\s)\\s+in (?:(?:all |source )?files?|(?:${LANGUAGE}|${EXTENSION})(?: (?:code|files?))?)$`,
    'i',
);

const FORMATTING_SUBJECTS = [
    /^(?:unnecessary |trailing )?semi-?colons?(?: at the end of (?:each |every )?(?:lines?|statements?))?$/i,
    /^ruby (?:does not|doesn't) require semi-?colons?(?: to terminate statements?)?$/i,
    new RegExp(
        `^(?:(?:single|double)[- ](?:quotes?|quoted strings?)|quote (?:style|marks))(?: (?:for|in) (?:${LANGUAGE} )?(?:strings?|attributes?|attribute values))?$`,
        'i',
    ),
    /^(?:(?:exactly|only|at most|no more than) )?(?:(?:one|a single|two|\d+) )?(?:extra |consecutive )?(?:blank|empty) lines?(?: between (?:functions|methods|classes|statements))?$/i,
    /^trailing (?:whitespace|spaces?|commas?)(?: at the end of (?:each )?lines?)?$/i,
    /^(?:indentation|indent(?:ing)? with (?:tabs|spaces|(?:two|four|\d+) spaces)|(?:two|four|\d+) spaces for indentation)(?:, never tabs)?$/i,
    /^(?:(?:maximum |max[- ])?line length|max(?:imum)?[- ]len)(?: (?:to|under|of|at most) \d+(?: characters)?)?$/i,
    /^brace (?:style|placement)$/i,
    /^(?:(?:one|a single|1) )?statements? per line$/i,
    /^tabs? (?:vs\.?|or|instead of) spaces?$/i,
];

/**
 * Formatting vocabulary anywhere in the title or body. The gate before #2754
 * declined on any of these; a substantive rule can mention them too, so the
 * compiler arms such a rule only on an explicit non-cosmetic model verdict.
 */
const FORMATTING_TERMS: RegExp[] = [
    /\bsemi-?colons?\b/i,
    /\b(single|double)[- ]quot/i,
    /\bquote (style|marks)\b/i,
    /\bblank lines?\b/i,
    /\bempty lines?\b/i,
    /\btrailing (whitespace|spaces?|commas?)\b/i,
    /\bindent(ation|ing|ed|s)?\b/i,
    /\bline length\b/i,
    /\blines? (under|over|longer than|of at most|at most) \d+\b/i,
    /\bmax(imum)?[- ]len\b/i,
    /\bbrace (style|placement)\b/i,
    /\bbraces? (go |goes |are |is )?on (the same|their own|a new) line\b/i,
    /\bstatements? per line\b/i,
    /\btabs? (vs\.?|or) spaces?\b/i,
];

const MAX_SUBJECT_SCAN = 2000;

function hasFormattingSubject(text?: string): boolean {
    // A later example or a formatting term inside a security instruction
    // doesn't establish the rule's subject. Defer ambiguous prose to the model.
    // The sentence split backtracks polynomially on a long run of punctuation,
    // so it reads at most the first MAX_SUBJECT_SCAN characters. Only the first
    // sentence matters; when it is still running at the cut, the subject is
    // unknown and the rule goes to the model.
    const full = (text ?? '').trim();
    const head = full.slice(0, MAX_SUBJECT_SCAN);
    const instruction = head.split(
        /(?:[;!?]|(?<!\bvs)\.)+(?=\s|$)|\r?\n/i,
        1,
    )[0];
    if (
        full.length > MAX_SUBJECT_SCAN &&
        /^[;!?.]*$/.test(head.slice(instruction.length))
    ) {
        return false;
    }
    const subject = instruction
        .trim()
        .replace(FORMATTING_DIRECTIVE, '')
        .replace(LANGUAGE_QUALIFIER, '');
    return FORMATTING_SUBJECTS.some((pattern) => pattern.test(subject));
}

export function isCosmeticRule(
    rule: Partial<Pick<IKodyRule, 'title' | 'rule'>>,
): boolean {
    return hasFormattingSubject(rule.title) || hasFormattingSubject(rule.rule);
}

export function mentionsFormatting(
    rule: Partial<Pick<IKodyRule, 'title' | 'rule'>>,
): boolean {
    const text = `${rule.title ?? ''}\n${rule.rule ?? ''}`;
    return FORMATTING_TERMS.some((term) => term.test(text));
}
