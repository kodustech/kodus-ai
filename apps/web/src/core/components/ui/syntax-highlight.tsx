"use client";

// The deep-module typings are declared by the package-root types.
import type {} from "react-syntax-highlighter";

import { lazy, Suspense } from "react";
import atomDark from "react-syntax-highlighter/dist/esm/styles/prism/atom-dark";
import type { ProgrammingLanguage } from "src/core/enums/programming-language";
import type { LiteralUnion } from "src/core/types";
import { cn } from "src/core/utils/components";

// Prism with every grammar is ~600 KB of JS, and every caller renders code
// inside a sheet, modal or detail panel. Load it on first render instead of
// with the page. Until it arrives, the same box shows the uncolored code.
const SyntaxHighlighter = lazy(
    () => import("react-syntax-highlighter/dist/esm/prism"),
);

const PlainCode: React.FC<{
    code: string;
    customStyle: React.CSSProperties;
    codeStyle: React.CSSProperties;
}> = ({ code, customStyle, codeStyle }) => (
    <pre style={{ ...atomDark['pre[class*="language-"]'], ...customStyle }}>
        <code
            className="**:font-mono"
            style={{ ...atomDark['code[class*="language-"]'], ...codeStyle }}>
            {code}
        </code>
    </pre>
);

export const SyntaxHighlight: React.FC<{
    children: string | undefined;
    className?: string;
    language: LiteralUnion<keyof typeof ProgrammingLanguage>;
    contentStyle?: React.CSSProperties;
    /**
     * Soft-wrap long lines (default). Pass `false` for indentation-sensitive
     * snippets: lines keep their shape and the block scrolls sideways
     * instead of folding a statement onto a new, differently-indented line.
     */
    wrap?: boolean;
}> = (props) => {
    const wrap = props.wrap !== false;
    const customStyle: React.CSSProperties = {
        borderRadius: "0.75rem",
        paddingLeft: "1.5rem",
        paddingRight: "1.5rem",
        paddingTop: "1rem",
        paddingBottom: "1rem",
        ...(wrap ? {} : { overflowX: "auto", tabSize: 4 }),
        ...props.contentStyle,
    };

    const appLanguageToSyntaxHighlighterLanguage = {
        jsts: "typescript",
        python: "python",
        java: "java",
        csharp: "csharp",
        dart: "dart",
        ruby: "ruby",
        go: "go",
        php: "php",
        kotlin: "kotlin",
        rust: "rust",
    } satisfies Record<keyof typeof ProgrammingLanguage, string>;

    const language =
        appLanguageToSyntaxHighlighterLanguage[
            props.language as keyof typeof appLanguageToSyntaxHighlighterLanguage
        ] ?? props.language;

    const code = props.children?.replace(/\n$/, "") ?? "";
    const codeStyle: React.CSSProperties = {
        whiteSpace: wrap ? "break-spaces" : "pre",
    };

    return (
        <div className={cn("text-sm", props.className)}>
            <Suspense
                fallback={
                    <PlainCode
                        code={code}
                        customStyle={customStyle}
                        codeStyle={codeStyle}
                    />
                }>
                <SyntaxHighlighter
                    style={atomDark}
                    language={language}
                    customStyle={customStyle}
                    codeTagProps={{
                        className: "**:font-mono",
                        style: codeStyle,
                    }}>
                    {code}
                </SyntaxHighlighter>
            </Suspense>
        </div>
    );
};
