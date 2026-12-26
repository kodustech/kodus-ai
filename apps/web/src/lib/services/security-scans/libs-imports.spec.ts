import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

// The root's TypeScript: the one this app installs has no compiler API.
import * as ts from "../../../../../../node_modules/typescript";

// The web build resolves packages from apps/web only: backend lib code the
// page imports as a value must not import any package (zod, mongoose...),
// directly or through the lib files it imports. Types are erased.
const WEB = join(__dirname, "../../..");
const ROOT = join(WEB, "../../..");

const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        if (statSync(path).isDirectory())
            return name === "node_modules" ? [] : files(path);
        return /\.(ts|tsx)$/.test(name) && !/\.spec\.tsx?$/.test(name)
            ? [path]
            : [];
    });

// Parsed, not matched: an import inside a comment or a string is no import.
const valueImports = (source: string) =>
    ts
        .createSourceFile("a.tsx", source, ts.ScriptTarget.Latest)
        .statements.flatMap((s) => {
            if (ts.isImportDeclaration(s)) {
                const clause = s.importClause;
                const named = clause?.namedBindings;
                const erased =
                    clause?.isTypeOnly ||
                    (!!named &&
                        !clause?.name &&
                        ts.isNamedImports(named) &&
                        named.elements.length > 0 &&
                        named.elements.every((e) => e.isTypeOnly));
                return erased ? [] : [s.moduleSpecifier];
            }
            // `export … from` loads the other file too.
            if (ts.isExportDeclaration(s) && s.moduleSpecifier && !s.isTypeOnly)
                return [s.moduleSpecifier];
            return [];
        })
        .filter(ts.isStringLiteral)
        .map((m) => m.text);

it("reads the imports of the code, not of its comments and strings", () => {
    expect(
        valueImports(
            [
                'import a from "a";',
                'import type { B } from "b";',
                'import { type C } from "c";',
                "import {",
                "    d,",
                '} from "d";',
                "/*",
                'import e from "e";',
                "*/",
                "const text = `",
                'import f from "f";',
                "`;",
                'export { g } from "g";',
                'import "h";',
            ].join("\n"),
        ),
    ).toEqual(["a", "d", "g", "h"]);
});

const resolveLib = (spec: string, from: string) => {
    const base = spec.startsWith("@libs/")
        ? join(ROOT, "libs", spec.slice("@libs/".length))
        : resolve(dirname(from), spec);
    return [base + ".ts", base + ".tsx", join(base, "index.ts")].find(
        existsSync,
    );
};

const packagesReached = (file: string, seen = new Set<string>()): string[] => {
    if (seen.has(file)) return [];
    seen.add(file);
    return valueImports(readFileSync(file, "utf8")).flatMap((spec) => {
        if (spec.startsWith(".") || spec.startsWith("@libs/")) {
            const next = resolveLib(spec, file);
            return next ? packagesReached(next, seen) : [];
        }
        return [`${file.slice(ROOT.length)} imports ${spec}`];
    });
};

it("imports no backend security-scan code that needs a package", () => {
    const offenders = files(WEB).flatMap((file) =>
        valueImports(readFileSync(file, "utf8"))
            .filter((spec) => spec.startsWith("@libs/security-scan/"))
            .flatMap((spec) => {
                const lib = resolveLib(spec, file);
                return lib ? packagesReached(lib) : [];
            }),
    );
    expect(offenders).toEqual([]);
});
