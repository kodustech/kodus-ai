import { isDeniedBefore, nearQuoteOf, sentenceOf } from './near-quote';

const TEXT = [
    'Support still tells owners the old name.',
    '| After | **Serviços e soluções › Integrações**, card **Brendi** in Minhas integrações |',
    'An order with an empty cart is now refused with 422 instead of created.',
    'Orders of a paid plan are not limited by the daily quota.',
].join(' ');

describe('nearQuoteOf', () => {
    it("gives the author's own span for a word written in the other language of the text", () => {
        expect(nearQuoteOf('**Serviços e soluções › Integrações**, card **Brendi** em Minhas integrações', TEXT)).toBe('**Serviços e soluções › Integrações**, card **Brendi** in Minhas integrações');
    });

    it('reads through emphasis marks, punctuation and case the copy lost', () => {
        expect(nearQuoteOf('serviços e soluções Integrações, card Brendi in Minhas integrações', TEXT)).toBe('**Serviços e soluções › Integrações**, card **Brendi** in Minhas integrações');
    });

    it('takes an article left out and one added', () => {
        const own = 'An order with an empty cart is now refused with 422 instead of created.';
        expect(nearQuoteOf('An order with empty cart is now refused with the 422 instead of created.', TEXT)).toBe(own);
        expect(nearQuoteOf('order with an empty cart is now refused with a 422', TEXT)).toBe('order with an empty cart is now refused with 422');
    });

    it.each([
        ['another number', 'An order with an empty cart is now refused with 400 instead of created.'],
        ['a number left out', 'An order with an empty cart is now refused with instead of created.'],
        ['a negation left out', 'Orders of a paid plan are limited by the daily quota.'],
        ['a negation added', 'An order with an empty cart is now not refused with 422 instead of created.'],
        ['a word that says the opposite', 'An order with an empty cart is now accepted with 422 instead of created.'],
        ['another subject', 'An invoice with an empty cart is now refused with 422 instead of created.'],
        ['a joining word the text does not have', 'Support still tells owners in old name.'],
        ['too few words to tell', 'owners an old name'],
        ['a sentence the text does not have', 'The checkout asks for the address before the payment method.'],
        ['nothing', ''],
    ])('gives nothing for %s', (_what, quote) => {
        expect(nearQuoteOf(quote, TEXT)).toBeUndefined();
    });

    it.each([
        ['<=', '>='],
        ['<', '>'],
        ['==', '!='],
        ['≤', '≥'],
        ['> -', '> '],
        ['> $', '> '],
    ])('reads "%s" and "%s" as two rules', (said, copied) => {
        const rule = (sign: string) => `Refuse the orders whose total ${sign}100 after the discount`;
        expect(nearQuoteOf(rule(copied), `${rule(said)}.`)).toBeUndefined();
        expect(nearQuoteOf(rule(said).replace('the orders', 'orders'), `${rule(said)}.`)).toBe(`${rule(said)}.`);
    });

    it('gives nothing over an empty text', () => {
        expect(nearQuoteOf('An order with an empty cart is refused.', '')).toBeUndefined();
    });
});

describe('sentenceOf', () => {
    it.each([
        ['ids with a dot', 'Before. We refuse **ids with a dot** (v1.2 too), with 400. After.', 'We refuse **ids with a dot** (v1.2 too), with 400.'],
        ['refused with 400', '- No migration - Ids with a dot are refused with 400 - Other', 'Ids with a dot are refused with 400'],
        ['answers 404', '| `store` missing | answers 404 with the reason |', 'answers 404 with the reason'],
        ['One. Two', 'Zero. One. Two. Three.', 'One. Two.'],
        ['not there', 'Something else.', 'not there'],
        ['refuse `a;b`', 'Now we refuse `a;b` ids; the rest stays.', 'Now we refuse `a;b` ids'],
        ['refuse ids', 'Never refuse ids by age. We refuse ids by shape.', 'We refuse ids by shape.'],
        ['refuse ids', 'Never refuse ids by age. Do not refuse ids by shape.', 'Never refuse ids by age.'],
    ])('of %j in %j', (span, text, sentence) => {
        expect(sentenceOf(span, text)).toBe(sentence);
    });
});

describe('isDeniedBefore', () => {
    const RULE = 'allow users to read private files';
    it.each([`Never ${RULE}.`, `We do not ${RULE}.`, `Don't **${RULE}**.`, `It must not again ${RULE}.`, `The app no longer ${RULE}.`, `Não ${RULE}.`])('reads the denial cut out of "%s"', (text) => {
        expect(isDeniedBefore(RULE, text)).toBe(true);
    });

    it.each([
        `We don't want to ${RULE}.`,
        `No endpoint should ${RULE}.`,
        `This PR must not start to ${RULE}.`,
        `Out of scope: ${RULE}.`,
        `Out of scope: ${RULE}, and to rename them.`,
        `Esta PR não deve ${RULE}.`,
        `Nenhuma rota passa a ${RULE}.`,
    ])('reads the denial earlier in the sentence of "%s"', (text) => {
        expect(isDeniedBefore(RULE, text)).toBe(true);
    });

    it.each([
        `No migration is needed. Admins ${RULE}.`,
        `- No migration - Admins ${RULE}`,
        `1. Never drop a file 2. Admins ${RULE}`,
        `| not today | Admins ${RULE} |`,
        `Not a refactor; admins ${RULE}.`,
        `Without a token, ${RULE}.`,
    ])('reads none in another sentence or item of "%s"', (text) => {
        expect(isDeniedBefore(RULE, text)).toBe(false);
    });

    it('reads a place that overlaps a denied one', () => {
        expect(isDeniedBefore('it. Do it.', 'Never do it. Do it. Do it.')).toBe(false);
    });

    it('reads a sentence of thousands of repeats in one pass', () => {
        expect(isDeniedBefore('ids ', `Never ${'ids '.repeat(200_000)}`)).toBe(true);
    }, 2_000);

    it.each([`Now ${RULE}.`, `They could not. ${RULE}.`, `Never ${RULE} by link; ${RULE} by role.`, 'Something else.', ''])('reads none in "%s"', (text) => {
        expect(isDeniedBefore(RULE, text)).toBe(false);
    });
});
