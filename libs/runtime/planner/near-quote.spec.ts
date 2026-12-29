import { nearQuoteOf } from './near-quote';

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
        expect(nearQuoteOf('serviços e soluções > Integrações, card Brendi in Minhas integrações', TEXT)).toBe('**Serviços e soluções › Integrações**, card **Brendi** in Minhas integrações');
    });

    it('takes a word left out and a word added', () => {
        const own = 'An order with an empty cart is now refused with 422 instead of created.';
        expect(nearQuoteOf('An order with an empty cart is refused with 422 instead of created.', TEXT)).toBe(own);
        expect(nearQuoteOf('An order with an empty cart is now being refused with 422 instead of created.', TEXT)).toBe(own);
    });

    it.each([
        ['another number', 'An order with an empty cart is now refused with 400 instead of created.'],
        ['a number left out', 'An order with an empty cart is now refused with instead of created.'],
        ['a negation left out', 'Orders of a paid plan are limited by the daily quota.'],
        ['a negation added', 'An order with an empty cart is now not refused with 422 instead of created.'],
        ['more words wrong than a slip', 'An invoice with a blank cart is now refused with 422 instead of created.'],
        ['too few words to tell', 'the old label'],
        ['a sentence the text does not have', 'The checkout asks for the address before the payment method.'],
        ['nothing', ''],
    ])('gives nothing for %s', (_what, quote) => {
        expect(nearQuoteOf(quote, TEXT)).toBeUndefined();
    });

    it('gives nothing when two spans are as close and say different things', () => {
        expect(nearQuoteOf('The list of large orders is sorted by date.', 'The list of open orders is sorted by date. The list of late orders is sorted by date.')).toBeUndefined();
    });

    it('keeps the whole sentence when the slip is on its last or its first word', () => {
        const own = 'An order with an empty cart is now refused with 422 instead of created.';
        expect(nearQuoteOf('An order with an empty cart is now refused with 422 instead of accepted.', TEXT)).toBe(own);
        expect(nearQuoteOf('One order with an empty cart is now refused with 422 instead of created.', TEXT)).toBe(own);
    });

    it('gives nothing over an empty text', () => {
        expect(nearQuoteOf('An order with an empty cart is refused.', '')).toBeUndefined();
    });
});
