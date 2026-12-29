import { isDeniedBefore, nearQuoteOf } from './near-quote';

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

describe('isDeniedBefore', () => {
    const RULE = 'allow users to read private files';
    it.each([`Never ${RULE}.`, `We do not ${RULE}.`, `Don't **${RULE}**.`, `It must not again ${RULE}.`, `The app no longer ${RULE}.`, `Não ${RULE}.`])('reads the denial cut out of "%s"', (text) => {
        expect(isDeniedBefore(RULE, text)).toBe(true);
    });

    it.each([`Now ${RULE}.`, `They could not. ${RULE}.`, `Never ${RULE} by link; ${RULE} by role.`, 'Something else.', ''])('reads none in "%s"', (text) => {
        expect(isDeniedBefore(RULE, text)).toBe(false);
    });
});
