import ts from 'typescript';

// NestJS dependency injection, read as graph edges (docs §9.8). A Nest app
// binds an implementation to a token in a module (`{ provide: TOKEN, useClass:
// Impl }`) and its consumers inject the token (`@Inject(TOKEN)`), imported from
// a contract file: no file but the module imports the implementation, so an
// import walk from a changed repository or adapter climbs module files and
// never reaches the controller whose handler runs it. This reads, per file, the
// bindings it declares and the tokens it injects, each as the file that
// declares the name and the name (`<file>#<name>`), so the walk can step from
// an implementation to the files that inject its token. File content is
// untrusted: the parse is bounded and nothing of the repository runs.

export const NEST_DI_LIMITS = {
    /** Syntax nodes visited per file. */
    nodesPerFile: 40_000,
    /** Bindings, and injected tokens, kept per file. */
    perFile: 200,
} as const;

/** A token bound to an implementation, each as `<file>#<exported name>`. */
export interface DiBinding {
    token: string;
    impl: string;
}

export interface DiFacts {
    /** `{ provide: T, useClass | useExisting: K }`, and `{ provide: T, useFactory, inject: [K] }`: T is served by K. */
    binds?: DiBinding[];
    /** `@Inject(T)` and constructor parameter types: the tokens the file's classes are given. */
    injects?: string[];
}

/** A file that may bind or inject: the parse runs only on these. */
const MAY_INJECT = /@Inject\s{0,4}\(|\bprovide\s{0,4}:|@(Injectable|Controller|Resolver)\s{0,4}\(/;

export const diKey = (file: string, name: string) => `${file}#${name}`;

/** The file and the name of a key. */
export function diKeyParts(key: string): { file: string; name: string } {
    const at = key.lastIndexOf('#');
    return { file: key.slice(0, at), name: key.slice(at + 1) };
}

/**
 * The bindings `path` declares and the tokens it injects, each named as the
 * file that declares it (through the file's imports, `resolve` turning a
 * specifier into a path; a name declared in the file itself is its own) and
 * the name. A name it cannot place (a global, an unresolved import) is left
 * out. Never throws.
 */
export function nestDiOf(path: string, script: string, resolve: (spec: string) => string | undefined): DiFacts {
    if (!MAY_INJECT.test(script)) return {};
    let facts: DiFacts;
    try {
        facts = diOf(path, script, resolve);
    } catch {
        // A text the parser cannot take (nesting past the stack) declares no binding: the graph only loses an edge.
        facts = {};
    }
    return facts;
}

function diOf(path: string, script: string, resolve: (spec: string) => string | undefined): DiFacts {
    const sf = ts.createSourceFile(path, script, ts.ScriptTarget.Latest, true, /\.[cm]?jsx?$/.test(path) ? ts.ScriptKind.JS : ts.ScriptKind.TS);
    // Local name to the key of what it names: imports, and the file's own top-level declarations.
    const named = new Map<string, string>();
    const namespaces = new Map<string, string>();
    for (const s of sf.statements) {
        if (ts.isImportDeclaration(s) && ts.isStringLiteralLike(s.moduleSpecifier) && s.importClause) {
            const file = resolve(s.moduleSpecifier.text);
            if (!file) continue;
            const c = s.importClause;
            if (c.name) named.set(c.name.text, diKey(file, 'default'));
            const b = c.namedBindings;
            if (b && ts.isNamespaceImport(b)) namespaces.set(b.name.text, file);
            if (b && ts.isNamedImports(b)) for (const e of b.elements) named.set(e.name.text, diKey(file, (e.propertyName ?? e.name).text));
        } else if ((ts.isClassDeclaration(s) || ts.isFunctionDeclaration(s)) && s.name) {
            named.set(s.name.text, diKey(path, s.name.text));
        } else if (ts.isVariableStatement(s)) {
            for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name)) named.set(d.name.text, diKey(path, d.name.text));
        }
    }
    const keyOf = (e: ts.Node | undefined): string | undefined => {
        if (!e) return undefined;
        if (ts.isIdentifier(e)) return named.get(e.text);
        if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression)) {
            const file = namespaces.get(e.expression.text);
            return file ? diKey(file, e.name.text) : undefined;
        }
        // `forwardRef(() => X)`.
        if (ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'forwardRef') {
            const fn = e.arguments[0];
            if (fn && ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) return keyOf(fn.body);
        }
        if (ts.isTypeReferenceNode(e)) return keyOf(e.typeName);
        if (ts.isQualifiedName(e) && ts.isIdentifier(e.left)) {
            const file = namespaces.get(e.left.text);
            return file ? diKey(file, e.right.text) : undefined;
        }
        return undefined;
    };
    const prop = (o: ts.ObjectLiteralExpression, name: string) => {
        for (const p of o.properties) if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name) return p.initializer;
        return undefined;
    };
    const binds: DiBinding[] = [];
    const injects = new Set<string>();
    let left = NEST_DI_LIMITS.nodesPerFile;
    const visit = (n: ts.Node) => {
        if (left-- <= 0) return;
        if (ts.isObjectLiteralExpression(n) && binds.length < NEST_DI_LIMITS.perFile) {
            const token = keyOf(prop(n, 'provide'));
            if (token) {
                const impls = [keyOf(prop(n, 'useClass')), keyOf(prop(n, 'useExisting'))];
                const inject = prop(n, 'useFactory') ? prop(n, 'inject') : undefined;
                if (inject && ts.isArrayLiteralExpression(inject)) impls.push(...inject.elements.map(keyOf));
                for (const impl of impls) if (impl && impl !== token) binds.push({ token, impl });
            }
        } else if (ts.isDecorator(n) && ts.isCallExpression(n.expression) && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === 'Inject') {
            const token = keyOf(n.expression.arguments[0]);
            if (token && injects.size < NEST_DI_LIMITS.perFile) injects.add(token);
        } else if (ts.isConstructorDeclaration(n)) {
            // A class injected by its type (an abstract class bound in a module) names its token as the parameter's type.
            for (const p of n.parameters) {
                const token = keyOf(p.type);
                if (token && injects.size < NEST_DI_LIMITS.perFile) injects.add(token);
            }
        }
        ts.forEachChild(n, visit);
    };
    visit(sf);
    return { ...(binds.length ? { binds } : {}), ...(injects.size ? { injects: [...injects] } : {}) };
}
