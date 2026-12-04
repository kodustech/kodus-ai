"use client";

// The deep-module typings are declared by the package-root types.
import type {} from "react-syntax-highlighter";

import React, {
    lazy,
    Suspense,
    useCallback,
    useEffect,
    useRef,
    useState,
} from "react";
import atomDark from "react-syntax-highlighter/dist/esm/styles/prism/atom-dark";
import { cn } from "src/core/utils/components";

// Prism with every grammar is ~600 KB of JS. Load it with the editor instead
// of with the page; until it arrives the overlay shows the same transparent
// text it shows before mount.
const PlainCode = ({ value }: { value: string }) => (
    <pre
        style={{
            margin: 0,
            padding: 0,
            fontFamily: "Fira Code, Monaco, monospace",
            fontSize: "13px",
            lineHeight: 1.5,
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
            color: "transparent",
        }}>
        {value}
    </pre>
);

const SyntaxHighlighter = lazy(
    () => import("react-syntax-highlighter/dist/esm/prism"),
);

type CodeInputSimpleProps = {
    value: string;
    onChangeAction: (value: string) => void;
    className?: string;
    placeholder?: string;
    disabled?: boolean;
    language?: string;
};

export function CodeInputSimple({
    value,
    onChangeAction,
    className,
    placeholder,
    disabled,
    language = "javascript",
}: CodeInputSimpleProps) {
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const highlightRef = useRef<HTMLDivElement>(null);
    const [isMounted, setIsMounted] = useState(false);

    useEffect(() => {
        setIsMounted(true);
    }, []);

    const handleScroll = useCallback(() => {
        if (textareaRef.current && highlightRef.current) {
            highlightRef.current.scrollLeft = textareaRef.current.scrollLeft;
            highlightRef.current.scrollTop = textareaRef.current.scrollTop;
        }
    }, []);

    return (
        <div
            className={cn(
                "ring-card-lv3 relative w-full overflow-hidden rounded-lg ring-1",
                "focus-within:ring-primary/30 transition-all duration-200 focus-within:ring-2",
                "bg-card-lv2",
                className,
            )}>
            {/* Highlight Background */}
            <div
                ref={highlightRef}
                className="pointer-events-none absolute inset-0 overflow-auto rounded-lg"
                style={{
                    padding: "12px",
                    fontFamily: "Fira Code, Monaco, monospace",
                    fontSize: "13px",
                    lineHeight: 1.5,
                    minHeight: "120px",
                    maxHeight: "400px",
                }}
                suppressHydrationWarning>
                {isMounted ? (
                    <Suspense fallback={<PlainCode value={value} />}>
                        <SyntaxHighlighter
                            language={language}
                            style={atomDark}
                            customStyle={{
                                margin: 0,
                                padding: 0,
                                backgroundColor: "transparent",
                                fontSize: "13px",
                                fontFamily: "Fira Code, Monaco, monospace",
                                lineHeight: 1.5,
                            }}
                            wrapLines={true}
                            lineProps={{
                                style: {
                                    whiteSpace: "pre-wrap",
                                    wordBreak: "break-word",
                                },
                            }}>
                            {value}
                        </SyntaxHighlighter>
                    </Suspense>
                ) : (
                    <PlainCode value={value} />
                )}
            </div>

            {/* Textarea Input */}
            <textarea
                ref={textareaRef}
                value={value}
                onChange={(e) => onChangeAction(e.target.value)}
                onScroll={handleScroll}
                disabled={disabled}
                placeholder={placeholder}
                className={cn(
                    "relative w-full resize-none outline-none",
                    "placeholder:text-text-placeholder/30 rounded-lg",
                    "selection:bg-primary/50 caret-white selection:text-white",
                    "font-mono text-sm",
                    disabled &&
                        "pointer-events-none cursor-not-allowed opacity-50",
                )}
                style={{
                    color: "transparent",
                    caretColor: "#ffffff",
                    backgroundColor: "transparent",
                    fontFamily: "Fira Code, Monaco, monospace",
                    fontSize: "13px",
                    lineHeight: 1.5,
                    padding: "12px",
                    margin: 0,
                    border: "none",
                    minHeight: "120px",
                    maxHeight: "400px",
                    whiteSpace: "pre-wrap",
                    wordWrap: "break-word",
                    overflowWrap: "break-word",
                    position: "relative",
                    zIndex: 1,
                    tabSize: 2,
                }}
            />
        </div>
    );
}
