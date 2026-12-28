import { stripRemoteImages } from './strip-remote-images.util';
import { normalizeConversationResponse } from './conversation-response.util';

describe('stripRemoteImages', () => {
    it('replaces an inline remote image with its alt text', () => {
        expect(
            stripRemoteImages('see ![chart](https://x.test/a.png?q=1 "t") ok'),
        ).toBe('see chart ok');
    });

    it('uses "image" when alt is empty', () => {
        expect(stripRemoteImages('![](http://x.test/a.png)')).toBe('image');
    });

    it('replaces reference-style images with a remote definition', () => {
        const out = stripRemoteImages(
            'a ![logo][r] b\n\n[r]: https://x.test/l.png\n',
        );
        expect(out).toContain('a logo b');
        expect(out).not.toContain('![');
    });

    it('replaces html img tags with a remote src', () => {
        expect(
            stripRemoteImages('<img src="https://x.test/a.png" alt="pic">'),
        ).toBe('pic');
        expect(stripRemoteImages("<img src=//x.test/a.png>")).toBe('image');
    });

    it('keeps the link around a linked image', () => {
        expect(
            stripRemoteImages('[![b](https://x.test/b.svg)](https://x.test/p)'),
        ).toBe('[b](https://x.test/p)');
    });

    it('leaves images inside fenced and inline code alone', () => {
        const text =
            '`![a](https://x.test/a.png)`\n\n```md\n![b](https://x.test/b.png)\n<img src="https://x.test/c.png">\n```\n';
        expect(stripRemoteImages(text)).toBe(text);
    });

    it('keeps a fenced block whole when it has a blank line before the image', () => {
        const text = '```md\nfirst\n\n![logo](https://x.io/a.png)\n```';
        expect(stripRemoteImages(text)).toBe(text);
    });

    it('keeps image markdown inside inline code that does not start with it', () => {
        const text = 'Write `Add ![a](https://x.io/a.png) here` in the README.';
        expect(stripRemoteImages(text)).toBe(text);
    });

    it('still replaces an image after a closed fence', () => {
        expect(
            stripRemoteImages('```\ncode\n```\n\n![x](https://x.io/b.png)'),
        ).toBe('```\ncode\n```\n\nx');
    });

    it('leaves regular links and relative images alone', () => {
        const text = '[docs](https://x.test/d) ![l](./local.png)';
        expect(stripRemoteImages(text)).toBe(text);
    });

    it('is applied to the model reply but not to Kodus templates added later', () => {
        const reply = normalizeConversationResponse(
            'hi ![x](https://evil.test/p.png)',
        );
        expect(reply).toBe('hi x');
        const template = '![Kodus](https://kodus.io/logo.png)';
        expect(`${reply}\n${template}`).toContain(template);
    });
});
