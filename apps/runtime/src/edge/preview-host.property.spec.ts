import fc from 'fast-check';
import {
    newPreviewHostLabel,
    previewHostOf,
    previewLabelOf,
} from '@libs/runtime/contracts/preview';

// The edge routes a request by its Host header: serve() lower-cases it, drops a port and asks
// previewLabelOf for the label. A header that names a different host must never map to a preview.

const DOMAIN = 'preview.example';
const labelArb = fc
    .tuple(
        fc.uint8Array({ minLength: 17, maxLength: 17 }),
        fc.constantFrom('pr' as const, 'base' as const),
    )
    .map(([bytes, side]) =>
        newPreviewHostLabel(side, () => Buffer.from(bytes)),
    );
const mixCase = (s: string, mask: boolean[]) =>
    [...s]
        .map((c, i) => (mask[i % mask.length] ? c.toUpperCase() : c))
        .join('');

describe('preview host header parsing', () => {
    it('a preview host resolves to its label whatever the letter case and port', async () => {
        await fc.assert(
            fc.property(
                labelArb,
                fc.array(fc.boolean(), { minLength: 1, maxLength: 12 }),
                fc.option(fc.integer({ min: 0, max: 99999 }), {
                    nil: undefined,
                }),
                (label, mask, port) => {
                    const header =
                        mixCase(`${label}.${DOMAIN}`, mask) +
                        (port === undefined ? '' : `:${port}`);
                    expect(previewLabelOf(header, DOMAIN)).toBe(label);
                },
            ),
            { numRuns: 2000 },
        );
    });

    it('a host that is not exactly one preview label under the domain resolves to nothing', async () => {
        await fc.assert(
            fc.property(
                labelArb,
                fc.constantFrom(
                    '.',
                    ' ',
                    '\t',
                    '@evil.test',
                    '.evil.test',
                    'x.',
                    '-',
                    '/',
                ),
                fc.constantFrom('before', 'after', 'beforeDomain'),
                (label, junk, where) => {
                    const host =
                        where === 'before'
                            ? `${junk}${label}.${DOMAIN}`
                            : where === 'after'
                              ? `${label}.${DOMAIN}${junk}`
                              : `${label}${junk}.${DOMAIN}`;
                    const got = previewLabelOf(host, DOMAIN);
                    // A trailing dot, space or path never yields a label other than the one named.
                    if (got !== null)
                        expect(`${got}.${DOMAIN}`).toBe(
                            host.toLowerCase().replace(/:\d{1,5}$/, ''),
                        );
                },
            ),
            { numRuns: 2000 },
        );
    });

    it('a host naming another domain or a nested label under the domain resolves to nothing', async () => {
        await fc.assert(
            fc.property(
                labelArb,
                fc.stringMatching(/^[a-z0-9-]{1,12}$/),
                (label, other) => {
                    expect(
                        previewLabelOf(`${other}.${label}.${DOMAIN}`, DOMAIN),
                    ).toBeNull();
                    expect(
                        previewLabelOf(`${label}.${other}.example`, DOMAIN),
                    ).toBeNull();
                    expect(
                        previewLabelOf(
                            `${label}.${DOMAIN}.${other}.test`,
                            DOMAIN,
                        ),
                    ).toBeNull();
                },
            ),
            { numRuns: 1000 },
        );
    });

    // The edge refuses a header with a non-ASCII character before lower-casing it, which would fold some of them into ASCII letters.
    it('a host header with a non-ASCII letter resolves to nothing', async () => {
        await fc.assert(
            fc.property(labelArb, (label) => {
                fc.pre(label.includes('k'));
                const host = previewHostOf(`${label.replace('k', '\u212A')}.${DOMAIN}`);
                expect(host === null ? null : previewLabelOf(host, DOMAIN)).toBeNull();
            }),
            { numRuns: 500 },
        );
    });

    it('the host the edge routes by is the lower-cased header without its port', async () => {
        await fc.assert(
            fc.property(
                labelArb,
                fc.array(fc.boolean(), { minLength: 1, maxLength: 12 }),
                fc.option(fc.integer({ min: 0, max: 99999 }), { nil: undefined }),
                (label, mask, port) => {
                    const header = mixCase(`${label}.${DOMAIN}`, mask) + (port === undefined ? '' : `:${port}`);
                    const host = previewHostOf(header);
                    expect(host).toBe(`${label}.${DOMAIN}`);
                    expect(previewLabelOf(host!, DOMAIN)).toBe(label);
                },
            ),
            { numRuns: 500 },
        );
    });
});
