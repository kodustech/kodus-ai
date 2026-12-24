import { renderToStaticMarkup } from "react-dom/server";

import { Markdown } from "@components/ui/markdown";

jest.mock("highlight.js/styles/github-dark.css", () => ({}), {
    virtual: true,
});

/**
 * Text shown as Markdown keeps its Markdown, and HTML written in it is shown
 * as text unless the caller says the text is its own.
 */
describe("Markdown", () => {
    const render = (text: string, options?: Record<string, unknown>) =>
        renderToStaticMarkup(<Markdown options={options}>{text}</Markdown>);

    it.each([
        ["base", '<base href="https://other.example/">'],
        [
            "meta",
            '<meta http-equiv="refresh" content="0;url=https://other.example/">',
        ],
        [
            "form",
            '<form action="https://other.example/c"><input name="q"></form>',
        ],
        ["link", '<link rel="stylesheet" href="https://other.example/x.css">'],
        ["object", '<object data="https://other.example/x"></object>'],
        ["embed", '<embed src="https://other.example/x">'],
        ["section", '<section style="position:fixed;inset:0">cover</section>'],
        ["img", '<img src="https://other.example/p.png">'],
        ["details", "<details><summary>More</summary>\n\nBody\n</details>"],
    ])("shows a written <%s> as text, not as an element", (tag, text) => {
        const html = render(`Before\n\n${text}\n\nAfter`);

        expect(html).not.toMatch(new RegExp(`<${tag}[\\s>/]`));
        expect(html).toContain(`&lt;${tag}`);
    });

    it("still renders Markdown: emphasis, lists, links, tables and code", () => {
        const html = render(
            [
                "**Possible null dereference**",
                "",
                "- first",
                "- second",
                "",
                "See [the docs](https://docs.example/page) and `inline()`.",
                "",
                "```ts",
                "const a = 1;",
                "```",
                "",
                "| a | b |",
                "| - | - |",
                "| 1 | 2 |",
            ].join("\n"),
        );

        expect(html).toContain("<strong>Possible null dereference</strong>");
        expect(html).toMatch(/<ul>[\s\S]*<li>first<\/li>/);
        expect(html).toContain('href="https://docs.example/page"');
        expect(html).toContain("<code>inline()</code>");
        expect(html).toMatch(/<pre>[\s\S]*const a = 1;/);
        expect(html).toContain("<table");
    });

    it("keeps a Markdown line break", () => {
        expect(render("one  \ntwo")).toMatch(/one<br\/?>\s*two/);
    });

    it("renders a collapsible block when the caller says the text is its own", () => {
        const html = render(
            "<details><summary>Guide</summary>\n\n- item\n</details>",
            { disableParsingRawHTML: false },
        );

        expect(html).toContain("<details>");
        expect(html).toContain("<summary>Guide</summary>");
    });
});
