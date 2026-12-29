import type { GateStep } from './gate';

// A page that writes a clock ("Next renewal: at 00:34") varies between rounds as the minute turns, and the whole text its
// step read is masked with it: a PR that rewrote every other line was "same result". The lines are compared here instead.

const TEXT_OF_STEP = /^step\.\d+\.value$/;
const NAMES_OF_DAYS =
    /(?<!\p{L})(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?(?!\p{L})|(?<!\p{L})(?:segunda|terça|quarta|quinta|sexta)(?:-feira)?(?!\p{L})|(?<!\p{L})(?:sábado|domingo|seg|ter|qua|qui|sex|sáb|dom)(?!\p{L})/giu;
const NAMES_OF_MONTHS =
    /(?<!\p{L})(?:jan(?:uary|eiro)?|feb(?:ruary)?|fev(?:ereiro)?|mar(?:ch|ço)?|apr(?:il)?|abr(?:il)?|may|maio?|june?|jun(?:ho)?|july?|jul(?:ho)?|aug(?:ust)?|ago(?:sto)?|sep(?:t(?:ember)?)?|set(?:embro)?|oct(?:ober)?|out(?:ubro)?|nov(?:ember|embro)?|dec(?:ember)?|dez(?:embro)?)(?!\p{L})/giu;
/** Says how long ago or how soon: another text as the minutes pass ("just now", "2 minutes ago"). */
const RELATIVE_TIME = /(?<!\p{L})(?:now|ago|today|tonight|yesterday|tomorrow|agora|atrás|há|hoje|ontem|amanhã)(?!\p{L})/iu;

/** A number, or an id that has one (`AB12`, a UUID): each machine may write its own. */
const WITH_A_DIGIT = /[\p{L}\d_-]*\d[\p{L}\d_-]*/gu;

/** The lines a text shows, their numbers, ids and names of days and months set aside; a line of a relative time is not read. */
function linesOf(text: string | undefined): Set<string> {
    const lines = (text ?? '').split('\n').filter((line) => /\p{L}/u.test(line) && !RELATIVE_TIME.test(line));
    return new Set(lines.map((line) => line.replace(NAMES_OF_DAYS, '@').replace(NAMES_OF_MONTHS, '@').replace(WITH_A_DIGIT, '#').replace(/\s+/g, ' ').trim()));
}

/**
 * Whether one side shows a line on every round that the other shows on none, in a page text whose rounds vary. Each side
 * needs two rounds, and a text on all of them: a line that comes and goes, and a number that changed, say nothing.
 */
export function linesDiffer(field: string, base: readonly GateStep[], pr: readonly GateStep[]): boolean {
    if (!TEXT_OF_STEP.test(field) || [...base, ...pr].some((s) => !s.fields[field])) return false;
    const read = (side: readonly GateStep[]) => side.map((s) => linesOf(s.fields[field]));
    const [onMain, onPr] = [read(base), read(pr)];
    const own = (has: Array<Set<string>>, lacks: Array<Set<string>>) => [...has[0]].some((line) => has.every((r) => r.has(line)) && !lacks.some((r) => r.has(line)));
    return base.length > 1 && (own(onMain, onPr) || own(onPr, onMain));
}
