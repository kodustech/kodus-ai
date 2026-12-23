import { samlAssertionUse } from './saml-assertion-use';

const NOW = new Date('2030-01-01T10:00:00.000Z');
const MARGIN = 5 * 60 * 1000;

const profileOf = (assertion: unknown) => ({ getAssertion: () => assertion });
const assertion = (attrs: {
    id?: string;
    conditionsEnd?: string;
    confirmationEnds?: (string | undefined)[];
}) => ({
    Assertion: {
        $: attrs.id === undefined ? {} : { ID: attrs.id },
        Conditions: [
            {
                $: attrs.conditionsEnd
                    ? { NotOnOrAfter: attrs.conditionsEnd }
                    : {},
            },
        ],
        Subject: [
            {
                SubjectConfirmation: (attrs.confirmationEnds ?? []).map(
                    (end) => ({
                        SubjectConfirmationData: [
                            { $: end ? { NotOnOrAfter: end } : {} },
                        ],
                    }),
                ),
            },
        ],
    },
});

describe('samlAssertionUse', () => {
    it('takes the signed assertion ID and keeps it past the latest end the assertion names', () => {
        const use = samlAssertionUse(
            profileOf(
                assertion({
                    id: '_a1',
                    conditionsEnd: '2030-01-01T10:01:00.000Z',
                    confirmationEnds: ['2030-01-01T10:05:00.000Z'],
                }),
            ),
            NOW,
        );

        expect(use).toEqual({
            assertionId: '_a1',
            keepUntil: new Date(
                Date.parse('2030-01-01T10:05:00.000Z') + MARGIN,
            ),
        });
    });

    it('keeps an ID for 30 days when the assertion names no end', () => {
        const use = samlAssertionUse(profileOf(assertion({ id: '_a2' })), NOW);

        expect(use?.keepUntil).toEqual(
            new Date(NOW.getTime() + 30 * 24 * 60 * 60 * 1000),
        );
    });

    it('ignores an end that is not a date', () => {
        const use = samlAssertionUse(
            profileOf(
                assertion({
                    id: '_a3',
                    conditionsEnd: 'soon',
                    confirmationEnds: ['2030-01-01T10:02:00.000Z'],
                }),
            ),
            NOW,
        );

        expect(use?.keepUntil).toEqual(
            new Date(Date.parse('2030-01-01T10:02:00.000Z') + MARGIN),
        );
    });

    it.each([
        ['no ID', profileOf(assertion({}))],
        ['a blank ID', profileOf(assertion({ id: '  ' }))],
        ['no assertion', profileOf(undefined)],
        ['a profile without the parsed assertion', {}],
        ['no profile', undefined],
    ])('is null for %s', (_label, profile) => {
        expect(samlAssertionUse(profile as any, NOW)).toBeNull();
    });
});
