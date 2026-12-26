import { posix } from 'path';
import ts from 'typescript';

import { controllerPrefix } from '@libs/runtime/entry-points/extract';

// The HTTP entry points that reach a changed function, found by parsers (never
// a model). `reach.ts` says which route files import a changed file; this adds
// what a file-level walk cannot: which of those routes calls the changed
// function (a name followed through the imports and the calls of each file on
// the way), the mount prefixes between the route's router and the app, and,
// for a Firebase onRequest export, the URL the functions emulator serves it
// under: /<project>/<region>/<export names joined by "-">/<route>.
// File content is untrusted: every walk and parse here is bounded, and nothing
// of the repository runs.

export const ENTRY_FINDER_LIMITS = {
    /** Route files one changed file keeps, nearest first (a shared helper has many importers; the ones that call the changed function can sit past the nearest few). */
    routeFiles: 16,
    /** Files one upward walk visits. */
    upNodes: 400,
    /** Import hops of an upward walk. */
    upDepth: 6,
    /** Files read again (parsed) for one changed file. */
    texts: 100,
    /** Syntax nodes visited per file. */
    nodesPerFile: 40_000,
    /** Importers of one file read per level, when looking for the export that names a function. */
    importersPerLevel: 12,
    /** Levels of re-exports followed from a function file to its codebase's index. */
    exportLevels: 4,
    /** Importer paths from a route file down to the changed file that are followed; past it the route answers unknown, never no. */
    pathsPerRoute: 32,
    /** Steps of the search for those paths. */
    pathSteps: 4_000,
    /** Candidates kept per changed file. */
    candidates: 8,
    /** Names a change may seed the walk with. */
    seedNames: 20,
    /** Time one call spends, on top of the reads. */
    millis: 5_000,
    /** Bytes `read` keeps of a file when the caller does not say (`readLimit`). */
    readBytes: 384 * 1024,
} as const;

export interface FinderNode {
    imports: string[];
    routes: string[];
    /** The file declares a Firebase `onRequest` function. */
    http?: true;
}
export type FinderNodes = Map<string, FinderNode | null>;

/** Whether the route's handler reaches the changed function: followed through the code (yes, no) or not followable (unknown). */
export type CallsChanged = 'yes' | 'no' | 'unknown';

export interface EntryCandidate {
    /** `METHOD /path` as the route file declares it. */
    declared: string;
    /** The route as the app serves it, mount prefixes applied; the same as `declared` when no mount was found. */
    route: string;
    /** The file that declares the route. */
    file: string;
    /** Imports between the changed file and the route file. */
    hops: number;
    /** From the changed file up to the route file, and on to the function file when one was found. */
    chain: string[];
    calls: CallsChanged;
    /** The Firebase function that serves the route, when the walk found one. */
    function?: { file: string; exportName: string; region: string };
    /** Path under the functions emulator host: /<project>/<region>/<exportName><route path>. The project is `<project>` when unknown. */
    urlPath?: string;
}

// ---- what one file says -----------------------------------------------------

interface ImportFact {
    local: string;
    /** '*' for a namespace (or a whole `require`), 'default', else the exported name. */
    imported: string;
    spec: string;
}
interface ReexportFact {
    spec: string;
    kind: 'star' | 'ns' | 'named';
    ns?: string;
    names?: { exported: string; imported: string }[];
}
/** A name that holds members: used through `Name.member` (or `this.x.member` for a class), so a change in one member reaches only the code that names that member. */
export interface Container {
    members: Set<string>;
    /** A class (or an instance of one): its members are reached through an injected instance as well, by their bare names. */
    instance: boolean;
}
export interface Facts {
    /** Top-level declarations (functions, variables, class members, object members): name to the names its code mentions. */
    fns: Map<string, Set<string>>;
    /** Exported name to the local name that holds it. */
    exports: Map<string, string>;
    reexports: ReexportFact[];
    imports: ImportFact[];
    /** `.use(prefix?, ref)`: a router mounted under a prefix. */
    uses: { prefix: string; ref: string }[];
    /** `METHOD /path` of each route call or decorated method to the names its handler mentions. */
    routes: Map<string, Set<string>>;
    httpExports: { name: string; region?: string; refs: Set<string> }[];
    /** Objects and classes that hold named members (`const U = { a() {} }`, `class U { a() {} }`, `export default { a() {} }`): container to its member names. */
    containers: Map<string, Container>;
    /** CommonJS exports: names are not followed, so a "no" about this file is not certain. */
    opaque: boolean;
    /**
     * Imported name (a class, an interface or an `@Inject` token) to the `this.<property>` names a class of the file is given
     * it under (constructor parameter properties, typed class properties). Absent when the file also takes it any other way
     * (a plain constructor parameter), since the instance can then sit under any name.
     */
    injected: Map<string, Set<string>>;
    /** The text was cut at the reader's byte limit: its exports and the members of its objects (usually at the end) may be missing, so a "no" about this file is not certain. */
    truncated?: true;
}

const HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all']);
const NEST_METHODS: Record<string, string> = { Get: 'GET', Post: 'POST', Put: 'PUT', Patch: 'PATCH', Delete: 'DELETE', Head: 'HEAD', Options: 'OPTIONS', All: 'ALL' };

function kindOf(path: string): ts.ScriptKind {
    if (/\.[cm]?tsx$/.test(path)) return ts.ScriptKind.TSX;
    if (/\.[cm]?jsx$/.test(path)) return ts.ScriptKind.JSX;
    if (/\.[cm]?js$/.test(path)) return ts.ScriptKind.JS;
    return ts.ScriptKind.TS;
}

const joinRoute = (...parts: string[]) => {
    const joined = `/${parts.join('/')}`.replace(/\/{2,}/g, '/');
    return joined.length > 1 ? joined.replace(/\/$/, '') : joined;
};

const stringOf = (n: ts.Node | undefined): string | undefined => (n && ts.isStringLiteralLike(n) ? n.text : undefined);

const BARE = '@bare:';
const THIS = '@this:';
/** `this` used other than as `this.x` (`const { save } = this`, `this['save']`, passed around): it can reach anything the class holds. */
const THIS_ANY = '@this:*';

/** Every identifier under `node` (property names included): the names its code mentions. */
function refsOf(node: ts.Node | undefined, into: Set<string> = new Set(), budget = { left: ENTRY_FINDER_LIMITS.nodesPerFile }): Set<string> {
    if (!node) return into;
    const visit = (n: ts.Node) => {
        if (budget.left-- <= 0) return;
        if (n.kind === ts.SyntaxKind.ThisKeyword) {
            const p = n.parent;
            if (!(p && ts.isPropertyAccessExpression(p) && p.expression === n)) into.add(THIS_ANY);
        }
        if (ts.isIdentifier(n)) {
            into.add(n.text);
            // `X.y` is also kept as one name; a use of `X` that is not `X.y` (passed around, `new X()`, a type) is `@bare:X`: it can reach any member.
            const p = n.parent;
            if (p && ts.isPropertyAccessExpression(p) && p.expression === n) into.add(`${n.text}.${p.name.text}`);
            else if (!(p && ts.isPropertyAccessExpression(p) && p.name === n)) into.add(`${BARE}${n.text}`);
            // `this.x.y` is kept as `@this:x.y`; `this.x` used any other way (passed around, destructured) is `@this:x`: it can reach any member of what x holds.
            else if (p.expression.kind === ts.SyntaxKind.ThisKeyword) {
                const g = p.parent;
                into.add(g && ts.isPropertyAccessExpression(g) && g.expression === p ? `${THIS}${n.text}.${g.name.text}` : `${THIS}${n.text}`);
            }
        }
        ts.forEachChild(n, visit);
    };
    visit(node);
    return into;
}

const addAll = (to: Set<string>, from: Iterable<string>) => {
    for (const x of from) to.add(x);
};

function addFn(fns: Map<string, Set<string>>, name: string, refs: Set<string>) {
    const cur = fns.get(name);
    if (cur) addAll(cur, refs);
    else fns.set(name, refs);
}

const isExportedStatement = (s: ts.Node) => ts.canHaveModifiers(s) && !!ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
const isDefaultStatement = (s: ts.Node) => ts.canHaveModifiers(s) && !!ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);

/** A call of `onRequest(...)` or `<x>.https.onRequest(...)` inside `init`. */
function onRequestCall(init: ts.Node): boolean {
    let found = false;
    const budget = { left: 2_000 };
    const visit = (n: ts.Node) => {
        if (found || budget.left-- <= 0) return;
        if (ts.isCallExpression(n)) {
            const c = n.expression;
            if ((ts.isIdentifier(c) && c.text === 'onRequest') || (ts.isPropertyAccessExpression(c) && c.name.text === 'onRequest')) found = true;
        }
        ts.forEachChild(n, visit);
    };
    visit(init);
    return found;
}

function regionOf(init: ts.Node, source: string): string | undefined {
    const text = source.slice(init.getStart(), Math.min(init.getEnd(), init.getStart() + 600));
    return /\bregion\(\s*['"`]([\w-]+)['"`]/.exec(text)?.[1] ?? /\bregion\s*:\s*['"`]([\w-]+)['"`]/.exec(text)?.[1];
}

/** What the code of one file says about names, imports, routes and Firebase exports. Never throws. */
export function parseFacts(path: string, text: string): Facts {
    const facts: Facts = { fns: new Map(), exports: new Map(), reexports: [], imports: [], uses: [], routes: new Map(), httpExports: [], containers: new Map(), injected: new Map(), opaque: /\bmodule\.exports\b|(^|[^\w.])exports\.\w+\s*=/.test(text) };
    let sf: ts.SourceFile;
    try {
        sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kindOf(path));
    } catch {
        facts.opaque = true;
        return facts;
    }
    // `const u = new U()` and `export default new U()` hold what the class U holds.
    const aliases: { name: string; init: ts.Expression }[] = [];
    const plain = new Set<string>();
    for (const s of sf.statements) {
        if (ts.isImportDeclaration(s)) {
            const spec = stringOf(s.moduleSpecifier);
            const c = s.importClause;
            if (!spec || !c) continue;
            if (c.name) facts.imports.push({ local: c.name.text, imported: 'default', spec });
            const b = c.namedBindings;
            if (b && ts.isNamespaceImport(b)) facts.imports.push({ local: b.name.text, imported: '*', spec });
            if (b && ts.isNamedImports(b)) for (const e of b.elements) facts.imports.push({ local: e.name.text, imported: (e.propertyName ?? e.name).text, spec });
        } else if (ts.isExportDeclaration(s)) {
            const spec = stringOf(s.moduleSpecifier);
            const clause = s.exportClause;
            if (spec) {
                if (!clause) facts.reexports.push({ spec, kind: 'star' });
                else if (ts.isNamespaceExport(clause)) facts.reexports.push({ spec, kind: 'ns', ns: clause.name.text });
                else facts.reexports.push({ spec, kind: 'named', names: clause.elements.map((e) => ({ exported: e.name.text, imported: (e.propertyName ?? e.name).text })) });
            } else if (clause && ts.isNamedExports(clause)) {
                for (const e of clause.elements) facts.exports.set(e.name.text, (e.propertyName ?? e.name).text);
            }
        } else if (ts.isExportAssignment(s)) {
            const local = ts.isIdentifier(s.expression) ? s.expression.text : 'default';
            if (local === 'default') addFn(facts.fns, 'default', refsOf(s.expression));
            if (local === 'default' && ts.isObjectLiteralExpression(s.expression)) {
                facts.containers.set('default', { members: memberNames(s.expression), instance: false });
                for (const p of s.expression.properties) if (p.name && ts.isIdentifier(p.name)) addFn(facts.fns, p.name.text, refsOf(p));
            } else if (local === 'default') aliases.push({ name: 'default', init: s.expression });
            facts.exports.set('default', local);
        } else if (ts.isFunctionDeclaration(s)) {
            const name = s.name?.text ?? (isDefaultStatement(s) ? 'default' : undefined);
            if (!name) continue;
            addFn(facts.fns, name, refsOf(s));
            if (isExportedStatement(s)) facts.exports.set(isDefaultStatement(s) ? 'default' : name, name);
        } else if (ts.isClassDeclaration(s)) {
            const name = s.name?.text ?? (isDefaultStatement(s) ? 'default' : undefined);
            for (const m of s.members) if (m.name && ts.isIdentifier(m.name)) addFn(facts.fns, m.name.text, refsOf(m));
            if (name) facts.containers.set(name, { members: new Set(s.members.flatMap((m) => (m.name && ts.isIdentifier(m.name) ? [m.name.text] : []))), instance: true });
            if (name && isExportedStatement(s)) facts.exports.set(isDefaultStatement(s) ? 'default' : name, name);
            if (name && !facts.fns.has(name)) facts.fns.set(name, new Set());
            nestRoutes(s, facts);
            injectedInto(s, facts.injected, plain);
        } else if (ts.isVariableStatement(s)) {
            const exported = isExportedStatement(s);
            for (const d of s.declarationList.declarations) {
                const init = d.initializer;
                if (init && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === 'require' && stringOf(init.arguments[0])) {
                    const spec = stringOf(init.arguments[0])!;
                    if (ts.isIdentifier(d.name)) facts.imports.push({ local: d.name.text, imported: '*', spec });
                    else if (ts.isObjectBindingPattern(d.name)) for (const e of d.name.elements) if (ts.isIdentifier(e.name)) facts.imports.push({ local: e.name.text, imported: (e.propertyName && ts.isIdentifier(e.propertyName) ? e.propertyName : e.name).text, spec });
                    continue;
                }
                if (!ts.isIdentifier(d.name)) continue;
                const name = d.name.text;
                addFn(facts.fns, name, refsOf(init));
                if (init && ts.isObjectLiteralExpression(init)) {
                    for (const p of init.properties) if (p.name && ts.isIdentifier(p.name)) addFn(facts.fns, p.name.text, refsOf(p));
                    facts.containers.set(name, { members: memberNames(init), instance: false });
                } else if (init) aliases.push({ name, init });
                if (exported) {
                    facts.exports.set(name, name);
                    if (init && onRequestCall(init)) facts.httpExports.push({ name, region: regionOf(init, sf.text), refs: refsOf(init) });
                }
            }
        }
    }
    for (const name of plain) facts.injected.delete(name);
    for (const { name, init } of aliases) {
        const made = ts.isNewExpression(init) && ts.isIdentifier(init.expression) ? facts.containers.get(init.expression.text) : undefined;
        if (made) facts.containers.set(name, { members: made.members, instance: true });
    }
    const budget = { left: ENTRY_FINDER_LIMITS.nodesPerFile };
    const visit = (n: ts.Node) => {
        if (budget.left-- <= 0) return;
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
            const method = n.expression.name.text;
            const first = stringOf(n.arguments[0]);
            if (HTTP_METHODS.has(method) && first?.startsWith('/')) {
                const key = `${method.toUpperCase()} ${first}`;
                const refs = facts.routes.get(key) ?? new Set<string>();
                n.arguments.slice(1).forEach((a) => refsOf(a, refs));
                facts.routes.set(key, refs);
            } else if (method === 'use' && n.arguments.length) {
                const last = n.arguments[n.arguments.length - 1];
                if (ts.isIdentifier(last)) facts.uses.push({ prefix: first ?? '', ref: last.text });
            }
        }
        ts.forEachChild(n, visit);
    };
    visit(sf);
    return facts;
}

/** The names a parameter or property is typed or `@Inject`ed with: `T`, `@Inject(TOKEN)`, `@Inject(forwardRef(() => T))`. */
function injectionNames(n: ts.ParameterDeclaration | ts.PropertyDeclaration): string[] {
    const out: string[] = [];
    if (n.type && ts.isTypeReferenceNode(n.type) && ts.isIdentifier(n.type.typeName)) out.push(n.type.typeName.text);
    for (const d of ts.canHaveDecorators(n) ? (ts.getDecorators(n) ?? []) : []) {
        const call = d.expression;
        if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression) || call.expression.text !== 'Inject') continue;
        let arg: ts.Node | undefined = call.arguments[0];
        if (arg && ts.isCallExpression(arg) && ts.isIdentifier(arg.expression) && arg.expression.text === 'forwardRef') {
            const fn = arg.arguments[0];
            arg = fn && ts.isArrowFunction(fn) && !ts.isBlock(fn.body) ? fn.body : undefined;
        }
        if (arg && ts.isIdentifier(arg)) out.push(arg.text);
    }
    return out;
}

/**
 * The `this.<property>` names a class is given each imported name under; a plain constructor parameter goes to `plain`.
 * An alias assigned exactly once, at the top level of the constructor (`this.alias = service`, `this.alias = this.service`),
 * is followed. Otherwise the old answer (any `.m(`) holds for a name, which goes to `plain`, when:
 * - an injected property is read as a value, meaning anything but the object of a further `.x` (a cast, a local, an
 *   argument, `??`), other than the right side of a followed alias;
 * - a property is assigned more than once anywhere in the class: every name it held;
 * - `this` itself is read as a value anywhere (stored, spread, passed, destructured): every name the class holds.
 * A wrong certain "no" is worse than a lost precise answer.
 */
function injectedInto(cls: ts.ClassDeclaration, into: Map<string, Set<string>>, plain: Set<string>) {
    /** Property to the names it holds; `params`: the constructor's parameter properties, which it reads by their bare name. */
    const props = new Map<string, string[]>();
    const params = new Map<string, string[]>();
    const hold = (names: string[], prop: string) => {
        for (const n of names) into.set(n, (into.get(n) ?? new Set()).add(prop));
        if (names.length) props.set(prop, [...new Set([...(props.get(prop) ?? []), ...names])]);
    };
    /** How many times each property is assigned: a parameter property and a field initializer count once. */
    const writes = new Map<string, number>();
    const wrote = (prop: string) => writes.set(prop, (writes.get(prop) ?? 0) + 1);
    let ctor: ts.ConstructorDeclaration | undefined;
    for (const m of cls.members) {
        if (ts.isPropertyDeclaration(m) && ts.isIdentifier(m.name)) {
            hold(injectionNames(m), m.name.text);
            if (m.initializer) wrote(m.name.text);
        }
        if (!ts.isConstructorDeclaration(m)) continue;
        ctor = m;
        for (const p of m.parameters) {
            const names = injectionNames(p);
            if (ts.isParameterPropertyDeclaration(p, m) && ts.isIdentifier(p.name)) {
                hold(names, p.name.text);
                params.set(p.name.text, names);
                wrote(p.name.text);
            } else names.forEach((n) => plain.add(n));
        }
    }
    const isThis = (e: ts.Node) => e.kind === ts.SyntaxKind.ThisKeyword;
    /** The property a `this.p` or `this['p']` node names; `null` for a computed key (it can be any). */
    const propOf = (n: ts.Node): string | null | undefined =>
        ts.isPropertyAccessExpression(n) && isThis(n.expression) ? n.name.text : ts.isElementAccessExpression(n) && isThis(n.expression) ? (ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text : null) : undefined;
    /** True when `n` is written, not read: the target of an assignment, a `++`/`--`, or a `delete`. */
    const written = (n: ts.Node) => {
        const p = n.parent;
        return (
            (ts.isBinaryExpression(p) && p.left === n && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment) ||
            ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)) ||
            ts.isDeleteExpression(p)
        );
    };
    const all = () => [...props.values()].flat();
    let anyWrite = false;
    let thisRead = false;
    const count = (n: ts.Node) => {
        const prop = propOf(n);
        if (prop !== undefined && written(n)) {
            if (prop === null) anyWrite = true;
            else wrote(prop);
        }
        // `this` read as a value: anything but the object of `.x` or `[x]`.
        if (isThis(n) && !((ts.isPropertyAccessExpression(n.parent) || ts.isElementAccessExpression(n.parent)) && n.parent.expression === n)) thisRead = true;
        ts.forEachChild(n, count);
    };
    for (const m of cls.members) count(m);
    if (thisRead || anyWrite) {
        all().forEach((x) => plain.add(x));
        return;
    }
    /** The names `e` holds when it reads an injected property: `this.<property>`, or a parameter property by name in the constructor. */
    const heldBy = (e: ts.Expression, inCtor: boolean) =>
        ts.isPropertyAccessExpression(e) && isThis(e.expression) ? props.get(e.name.text) : inCtor && ts.isIdentifier(e) ? params.get(e.text) : undefined;
    /** The right side of each followed alias: the one value read that is not sent to `plain`. */
    const followed = new Set<ts.Node>();
    for (const st of ctor?.body?.statements ?? []) {
        const a = ts.isExpressionStatement(st) && ts.isBinaryExpression(st.expression) && st.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken ? st.expression : undefined;
        const prop = a && ts.isPropertyAccessExpression(a.left) && isThis(a.left.expression) ? a.left.name.text : undefined;
        const names = prop && writes.get(prop) === 1 ? heldBy(a!.right, true) : undefined;
        if (!prop || !names) continue;
        hold(names, prop);
        followed.add(a!.right);
    }
    // A property assigned more than once: every name it held, by declaration or by any assignment, gets the old answer.
    for (const [prop, n] of writes) if (n > 1) props.get(prop)?.forEach((x) => plain.add(x));
    const readAsValue = (n: ts.Node, inCtor: boolean): string[] | undefined => {
        if (followed.has(n)) return undefined;
        const prop = propOf(n);
        const names = prop === null ? all() : prop !== undefined ? props.get(prop) : inCtor && ts.isIdentifier(n) && params.has(n.text) && isReference(n) ? params.get(n.text) : undefined;
        if (!names?.length || written(n)) return undefined;
        // The object of a further `.x` (a call on the instance, `this.svc?.x` too) is the use the routes follow.
        return ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n ? undefined : names;
    };
    const walk = (n: ts.Node, inCtor: boolean) => {
        readAsValue(n, inCtor)?.forEach((x) => plain.add(x));
        ts.forEachChild(n, (c) => walk(c, inCtor || n === ctor));
    };
    for (const m of cls.members) walk(m, false);
}

/** An identifier that reads a variable: not a declaration's name, a property key or the `.name` of an access. */
function isReference(n: ts.Identifier): boolean {
    const p = n.parent;
    if ((ts.isPropertyAccessExpression(p) || ts.isQualifiedName(p)) && (p as ts.PropertyAccessExpression).name === n) return false;
    if ((ts.isParameter(p) || ts.isVariableDeclaration(p) || ts.isBindingElement(p) || ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertySignature(p)) && (p as { name?: ts.Node }).name === n) return false;
    if (ts.isBindingElement(p) && p.propertyName === n) return false;
    if (ts.isTypeReferenceNode(p)) return false;
    return true;
}

const memberNames = (o: ts.ObjectLiteralExpression) => new Set(o.properties.flatMap((p) => (p.name && ts.isIdentifier(p.name) ? [p.name.text] : [])));

/** `@Controller('p')` with `@Get('x')` methods: route `GET /p/x` to what the method's code mentions. */
function nestRoutes(cls: ts.ClassDeclaration, facts: Facts) {
    const decorators = (n: ts.Node) => (ts.canHaveDecorators(n) ? (ts.getDecorators(n) ?? []) : []);
    const callOf = (d: ts.Decorator) => (ts.isCallExpression(d.expression) && ts.isIdentifier(d.expression.expression) ? { name: d.expression.expression.text, arg: stringOf(d.expression.arguments[0]) } : undefined);
    const decorator = decorators(cls).find((d) => callOf(d)?.name === 'Controller');
    if (!decorator) return;
    const sf = cls.getSourceFile();
    // One reading of the prefix with the extractor (a literal or a same-file constant); one it cannot read gives no route rather than a wrong one.
    const prefix = controllerPrefix(decorator.getText(sf), sf.text);
    if (prefix === undefined) return;
    for (const m of cls.members) {
        for (const d of decorators(m)) {
            const c = callOf(d);
            const method = c ? NEST_METHODS[c.name] : undefined;
            const given = ts.isCallExpression(d.expression) && d.expression.arguments.length > 0;
            // A method path that is not a literal is unknown: no route rather than the controller's own.
            if (c && method && (c.arg !== undefined || !given)) facts.routes.set(`${method} ${joinRoute(prefix, c.arg ?? '')}`, refsOf(m));
        }
    }
}

// ---- which names a change reaches ------------------------------------------

/**
 * The top-level names a change at `lines` of a file sits in: a function, a
 * variable, a method of a class or a function of an object. `undefined` when
 * none is found (changed lines only in imports or statements that run at
 * load): the change then reaches whatever imports the file.
 */
export function changedNamesOf(path: string, text: string, lines: readonly number[]): string[] | undefined {
    if (!lines.length) return undefined;
    let sf: ts.SourceFile;
    try {
        sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kindOf(path));
    } catch {
        return undefined;
    }
    const span = (n: ts.Node) => ({ from: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, to: sf.getLineAndCharacterOfPosition(n.getEnd()).line + 1 });
    const hit = (n: ts.Node) => {
        const { from, to } = span(n);
        return lines.some((l) => l >= from && l <= to);
    };
    const names = new Set<string>();
    for (const s of sf.statements) {
        if (!hit(s)) continue;
        if (ts.isFunctionDeclaration(s) && s.name) {
            names.add(s.name.text);
        } else if (ts.isClassDeclaration(s)) {
            const members = s.members.filter((m) => m.name && ts.isIdentifier(m.name) && hit(m));
            members.forEach((m) => names.add((m.name as ts.Identifier).text));
            if (!members.length && s.name) names.add(s.name.text);
        } else if (ts.isExportAssignment(s) && ts.isObjectLiteralExpression(s.expression)) {
            const members = s.expression.properties.filter((p) => p.name && ts.isIdentifier(p.name) && hit(p));
            members.forEach((p) => names.add((p.name as ts.Identifier).text));
            if (!members.length) names.add('default');
        } else if (ts.isVariableStatement(s)) {
            for (const d of s.declarationList.declarations) {
                if (!hit(d) || !ts.isIdentifier(d.name)) continue;
                const members = d.initializer && ts.isObjectLiteralExpression(d.initializer) ? d.initializer.properties.filter((p) => p.name && ts.isIdentifier(p.name) && hit(p)) : [];
                if (members.length) members.forEach((p) => names.add((p.name as ts.Identifier).text));
                else names.add(d.name.text);
            }
        }
    }
    return names.size ? [...names].slice(0, ENTRY_FINDER_LIMITS.seedNames) : undefined;
}

/** The names that reach `seeds` inside one file: a declaration whose code mentions a name already in the set joins it. */
function closure(facts: Facts, seeds: ReadonlySet<string>): Set<string> {
    const names = new Set(seeds);
    for (let again = true, rounds = 0; again && rounds < 50; rounds++) {
        again = false;
        for (const [name, refs] of facts.fns) {
            // A container joins when a member of it does (below), not when its code mentions a name.
            if (names.has(name) || facts.containers.has(name)) continue;
            for (const r of refs) {
                if (names.has(r)) {
                    names.add(name);
                    again = true;
                    break;
                }
            }
        }
    }
    return names;
}

/** Exported name to what of it the change reaches: `undefined` the name itself, or the members of a container it holds. */
type Reached = { members: string[]; instance: boolean } | undefined;
type Exported = Map<string, Reached>;

function exportsOf(facts: Facts, names: ReadonlySet<string>): Exported {
    const out: Exported = new Map();
    for (const [exported, local] of facts.exports) {
        const c = facts.containers.get(local);
        if (!c) {
            if (names.has(local)) out.set(exported, undefined);
            continue;
        }
        const members = names.has(local) ? [...c.members] : [...c.members].filter((m) => names.has(m));
        if (members.length) out.set(exported, { members, instance: c.instance });
    }
    return out;
}

/**
 * What an importer's code mentions when it uses `local`, the import of an export: the name, or its changed members only.
 * `held` are the `this.<property>` names the importer is given an instance of `local` under, when it is known.
 */
function useOf(local: string, got: Reached, into: Set<string>, held?: ReadonlySet<string>) {
    if (!got) return void into.add(local);
    into.add(`${BARE}${local}`);
    for (const m of got.members) {
        into.add(`${local}.${m}`);
        if (!got.instance) continue;
        // A class reaches its members through an injected instance too: `this.<property>.m()` when the property is known, else any `.m(`.
        if (held?.size) for (const prop of held) into.add(`${THIS}${prop}.${m}`);
        else into.add(m);
    }
    if (got.instance && held?.size) {
        for (const prop of held) into.add(`${THIS}${prop}`);
        into.add(THIS_ANY);
    }
}

type Resolve = (spec: string, from: string) => string | undefined;
/** Nest bindings: `<file>#<name>` of a token to the classes a module binds to it (reach.ts `bindingsOf`). */
export type Bindings = ReadonlyMap<string, readonly { file: string; name: string }[]>;

/**
 * Follow `seed` (names the change sits in, in `chain[0]`) up the chain of
 * importers to its last file; the names that reach each file at the end, or
 * `dead` when an importer on the way does not use any of them.
 */
export function followNames(chain: readonly string[], facts: ReadonlyMap<string, Facts>, seed: readonly string[], resolve: Resolve, bindings?: Bindings): { names: Set<string>; dead: boolean; opaque: boolean } | undefined {
    const first = facts.get(chain[0]);
    if (!first) return undefined;
    let names = closure(first, new Set(seed));
    let exported = exportsOf(first, names);
    let opaque = first.opaque || first.truncated === true;
    for (let i = 1; i < chain.length; i++) {
        const f = facts.get(chain[i]);
        if (!f) return undefined;
        opaque ||= f.opaque || f.truncated === true;
        const from = chain[i - 1];
        const seeds = new Set<string>();
        for (const imp of f.imports) {
            const file = resolve(imp.spec, chain[i]);
            if (file !== from) {
                // A Nest token bound to a class of `from`: the file is given an instance of it, so the class's changed members reach it as an injected instance's (`this.repo.m()`).
                for (const impl of file && bindings ? (bindings.get(`${file}#${imp.imported}`) ?? []) : []) {
                    const got = impl.file === from ? exported.get(impl.name) : undefined;
                    if (got) useOf(imp.local, { members: got.members, instance: true }, seeds, f.injected.get(imp.local));
                }
                continue;
            }
            if (imp.imported === '*') {
                // A namespace: `ns.name(` reaches the exports the change reaches, and `ns` used any other way can reach any of them.
                if (exported.size) {
                    seeds.add(`${BARE}${imp.local}`);
                    for (const name of exported.keys()) seeds.add(`${imp.local}.${name}`);
                }
            } else if (exported.has(imp.imported)) useOf(imp.local, exported.get(imp.imported), seeds, f.injected.get(imp.local));
        }
        const through: Exported = new Map();
        // `import X from './u'; export { X }` (or `export default X`): the import is passed on as it came, a container keeps its changed members.
        for (const [name, local] of f.exports) {
            if (f.containers.has(local)) continue;
            for (const imp of f.imports) {
                if (imp.local !== local || resolve(imp.spec, chain[i]) !== from) continue;
                if (imp.imported === '*') exported.size && through.set(name, undefined);
                else if (exported.has(imp.imported)) through.set(name, exported.get(imp.imported));
            }
        }
        for (const re of f.reexports) {
            if (resolve(re.spec, chain[i]) !== from) continue;
            if (re.kind === 'star') exported.forEach((v, k) => through.set(k, v));
            else if (re.kind === 'ns') exported.size && through.set(re.ns!, undefined);
            else for (const n of re.names ?? []) if (exported.has(n.imported)) through.set(n.exported, exported.get(n.imported));
        }
        if (!seeds.size && !through.size) return { names: new Set(), dead: true, opaque };
        names = closure(f, seeds);
        exported = new Map([...exportsOf(f, names), ...through]);
    }
    return { names, dead: false, opaque };
}

// ---- walking the graph ------------------------------------------------------

interface Visit {
    parent: string | undefined;
    hops: number;
}

/** Importers breadth first from `start`; `stopAt` files are kept but not passed through. */
function walkUp(start: string, rev: ReadonlyMap<string, string[]>, opts: { stopAt?: (f: string, hops: number) => boolean; depth: number; nodes: number }): Map<string, Visit> {
    const seen = new Map<string, Visit>([[start, { parent: undefined, hops: 0 }]]);
    let frontier = [start];
    for (let hops = 1; hops <= opts.depth && frontier.length && seen.size < opts.nodes; hops++) {
        const next: string[] = [];
        for (const f of frontier) {
            for (const importer of [...(rev.get(f) ?? [])].sort()) {
                if (seen.has(importer) || seen.size >= opts.nodes) continue;
                seen.set(importer, { parent: f, hops });
                if (!opts.stopAt?.(importer, hops)) next.push(importer);
            }
        }
        frontier = next;
    }
    return seen;
}

const chainTo = (file: string, seen: ReadonlyMap<string, Visit>): string[] => {
    const out: string[] = [];
    for (let f: string | undefined = file; f !== undefined && out.length < 50; f = seen.get(f)?.parent) out.push(f);
    return out.reverse();
};

/**
 * Every importer path from `route` down to `start` inside the walked graph
 * (simple paths, at most `depth` hops, never through another file that declares
 * routes), shortest first, each as a chain `start ... route`. `capped` when
 * there are more than `limit` paths or the search ran out of steps.
 */
function pathsDown(route: string, start: string, seen: ReadonlyMap<string, Visit>, rev: ReadonlyMap<string, string[]>, opts: { depth: number; limit: number; steps: number; declares: (f: string) => boolean }): { paths: string[][]; capped: boolean } {
    const down = new Map<string, string[]>();
    for (const f of seen.keys()) {
        for (const importer of rev.get(f) ?? []) if (seen.has(importer)) down.set(importer, [...(down.get(importer) ?? []), f]);
    }
    const hopsOf = (f: string) => seen.get(f)!.hops;
    const paths: string[][] = [];
    let capped = false;
    let steps = 0;
    const walk = (path: string[]) => {
        if (capped) return;
        const at = path[path.length - 1];
        if (at === start) {
            if (paths.length >= opts.limit) capped = true;
            else paths.push([...path].reverse());
            return;
        }
        const next = [...(down.get(at) ?? [])].sort((a, b) => hopsOf(a) - hopsOf(b) || (a < b ? -1 : 1));
        for (const c of next) {
            if (path.includes(c) || (c !== start && opts.declares(c)) || path.length + hopsOf(c) > opts.depth) continue;
            if (++steps > opts.steps) return void (capped = true);
            path.push(c);
            walk(path);
            path.pop();
            if (capped) return;
        }
    };
    walk([route]);
    return { paths, capped };
}

export interface FindEntriesInput {
    target: string;
    /** The target at the head and the new-side lines the change touches; absent: no name is followed. */
    head?: { text: string; lines: readonly number[] };
    nodes: FinderNodes;
    rev: ReadonlyMap<string, string[]>;
    /** Route files with this many imports, two or more hops away, are app roots that say nothing about the target. */
    hubImports: number;
    depth: number;
    nodesLimit: number;
    read: (paths: string[]) => Promise<Map<string, string | null>>;
    /** The most bytes of a file `read` returns (default ENTRY_FINDER_LIMITS.readBytes): a text that long was cut, and what it exports may be past the cut. */
    readLimit?: number;
    resolve: Resolve;
    /** Nest bindings among the files read: a step from an implementation to a file that injects its token is followed through the token. */
    bindings?: Bindings;
    /** The Firebase project id (`.firebaserc`), when known. */
    project?: string;
    outOfTime?: () => boolean;
}

const rank = (c: EntryCandidate) => [c.calls === 'yes' ? 0 : c.calls === 'unknown' ? 1 : 2, c.hops, c.chain.length] as const;

/**
 * The routes that reach `target`, the one whose handler calls the changed
 * function first, then nearest first; with the Firebase URL when the route's
 * app is an onRequest export. Never throws: [] when nothing is found.
 */
export async function findEntries(input: FindEntriesInput): Promise<EntryCandidate[]> {
    try {
        return await find(input);
    } catch {
        return [];
    }
}

async function find(input: FindEntriesInput): Promise<EntryCandidate[]> {
    const { target, nodes, rev } = input;
    const L = ENTRY_FINDER_LIMITS;
    const started = Date.now();
    const outOfTime = () => Date.now() - started > L.millis || input.outOfTime?.() === true;
    const declares = (f: string) => (nodes.get(f)?.routes.length ?? 0) > 0;
    const up = walkUp(target, rev, {
        depth: input.depth,
        nodes: input.nodesLimit,
        stopAt: declares,
    });
    const hub = (f: string, hops: number) => hops > 1 && (nodes.get(f)?.imports.length ?? 0) >= input.hubImports;
    const routeFiles = [...up]
        .filter(([f, v]) => declares(f) && !hub(f, v.hops))
        .sort((a, b) => a[1].hops - b[1].hops || (a[0] < b[0] ? -1 : 1))
        .slice(0, L.routeFiles)
        .map(([f]) => f);
    if (!routeFiles.length) return [];

    const texts = new Map<string, string | null>();
    if (input.head) texts.set(target, input.head.text);
    const readLimit = input.readLimit ?? L.readBytes;
    // A file read up to the limit was cut (a multi-byte cut can fall a few bytes short of it).
    const cut = new Set<string>();
    const wasCut = (t: string | null) => t != null && Buffer.byteLength(t) >= readLimit - 4;
    const load = async (paths: Iterable<string>) => {
        const missing = [...new Set(paths)].filter((p) => !texts.has(p)).slice(0, Math.max(0, L.texts - texts.size));
        if (!missing.length || outOfTime()) return;
        for (const [p, t] of await input.read(missing)) {
            texts.set(p, t);
            if (p !== target && wasCut(t)) cut.add(p);
        }
    };
    const factsMemo = new Map<string, Facts>();
    const factsOf = (f: string) => {
        const hit = factsMemo.get(f);
        if (hit) return hit;
        const t = texts.get(f);
        if (t == null) return undefined;
        const parsed = parseFacts(f, t);
        if (cut.has(f)) parsed.truncated = true;
        factsMemo.set(f, parsed);
        return parsed;
    };

    const found = new Map(routeFiles.map((r) => [r, pathsDown(r, target, up, rev, { depth: input.depth, limit: L.pathsPerRoute, steps: L.pathSteps, declares })]));
    // The shortest path always counts, even when the search of the others gave nothing.
    const chains = new Map(routeFiles.map((r) => [r, found.get(r)!.paths.length ? found.get(r)!.paths : [chainTo(r, up)]]));
    await load([...chains.values()].flat(2));
    const seed = input.head ? changedNamesOf(target, input.head.text, input.head.lines) : undefined;
    const out: EntryCandidate[] = [];
    for (const r of routeFiles) {
        if (outOfTime()) break;
        const paths = chains.get(r)!;
        const capped = found.get(r)!.capped;
        const routes = nodes.get(r)?.routes ?? [];
        const followed = seed ? paths.map((chain) => ({ chain, got: followNames(chain, new Map(chain.flatMap((f) => (factsOf(f) ? [[f, factsOf(f)!] as const] : []))), seed, input.resolve, input.bindings) })) : undefined;
        const rf = factsOf(r);
        const serving = await servingOf(r, input, load, factsOf, outOfTime);
        for (const declared of routes) {
            const refs = rf?.routes.get(declared);
            // yes: any path carries a changed name to the handler. no: every path is dead or misses it and none is opaque. Else unknown.
            let live: string[] | undefined;
            let sure = true;
            if (followed && refs) {
                for (const { chain, got } of followed) {
                    if (!got) sure = false;
                    else if ([...refs].some((n) => got.names.has(n))) {
                        live = chain;
                        break;
                    } else if (got.opaque) sure = false;
                }
            }
            const calls: CallsChanged = !followed || !refs ? 'unknown' : live ? 'yes' : sure && !capped ? 'no' : 'unknown';
            const chain = live ?? paths[0];
            const mount = serving?.mounts ?? '';
            const [method, path] = [declared.slice(0, declared.indexOf(' ')), declared.slice(declared.indexOf(' ') + 1)];
            const served = serving ? joinRoute(mount, path) : path;
            out.push({
                declared,
                route: `${method} ${served}`,
                file: r,
                hops: live ? live.length - 1 : up.get(r)!.hops,
                chain: serving ? [...chain, ...serving.chain.slice(1)] : chain,
                calls,
                ...(serving?.fn ? { function: serving.fn, urlPath: `/${input.project ?? '<project>'}/${serving.fn.region}/${serving.fn.exportName}${served === '/' ? '' : served}` } : {}),
            });
        }
    }
    return out
        .sort((a, b) => {
            const [x, y] = [rank(a), rank(b)];
            return x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || (a.route < b.route ? -1 : a.route > b.route ? 1 : 0);
        })
        .slice(0, L.candidates);
}

interface Serving {
    /** Mount prefixes between the route file and the app, outermost first, joined. */
    mounts: string;
    chain: string[];
    fn?: { file: string; exportName: string; region: string };
}

/** The Firebase function that serves a route file's router, through the mounts between them. */
async function servingOf(route: string, input: FindEntriesInput, load: (p: Iterable<string>) => Promise<void>, factsOf: (f: string) => Facts | undefined, outOfTime: () => boolean): Promise<Serving | undefined> {
    const L = ENTRY_FINDER_LIMITS;
    const http = (f: string) => nodes(f)?.http === true;
    const nodes = (f: string) => input.nodes.get(f);
    const up = walkUp(route, input.rev, { depth: input.depth, nodes: L.upNodes, stopAt: http });
    const fnFile = [...up].filter(([f]) => http(f)).sort((a, b) => a[1].hops - b[1].hops || (a[0] < b[0] ? -1 : 1))[0]?.[0];
    if (!fnFile || outOfTime()) return undefined;
    const chain = chainTo(fnFile, up);
    await load(chain);
    const mounts: string[] = [];
    for (let i = 0; i + 1 < chain.length; i++) {
        const parent = factsOf(chain[i + 1]);
        const locals = new Set((parent?.imports ?? []).filter((imp) => input.resolve(imp.spec, chain[i + 1]) === chain[i]).map((imp) => imp.local));
        mounts.unshift(parent?.uses.find((u) => locals.has(u.ref))?.prefix ?? '');
    }
    const ff = factsOf(fnFile);
    if (!ff?.httpExports.length) return undefined;
    const prev = chain.length > 1 ? chain[chain.length - 2] : undefined;
    const locals = new Set((ff.imports ?? []).filter((imp) => prev && input.resolve(imp.spec, fnFile) === prev).map((imp) => imp.local));
    const exp = ff.httpExports.find((e) => [...e.refs].some((r) => locals.has(r))) ?? ff.httpExports[0];
    const exportName = await exportedAs(fnFile, exp.name, input, load, factsOf, outOfTime);
    return { mounts: joinRoute(...mounts), chain, fn: { file: fnFile, exportName, region: exp.region ?? 'us-central1' } };
}

/**
 * The name the Firebase CLI deploys an export under: its own, with the group a
 * `export * as <group> from` gives it (joined with "-"), through re-exports up
 * to the codebase's index.
 */
async function exportedAs(file: string, name: string, input: FindEntriesInput, load: (p: Iterable<string>) => Promise<void>, factsOf: (f: string) => Facts | undefined, outOfTime: () => boolean): Promise<string> {
    const L = ENTRY_FINDER_LIMITS;
    const names = [name];
    let at = file;
    for (let level = 0; level < L.exportLevels && !outOfTime(); level++) {
        const importers = [...(input.rev.get(at) ?? [])].sort((a, b) => Number(posix.basename(b).startsWith('index.')) - Number(posix.basename(a).startsWith('index.')) || (a < b ? -1 : 1)).slice(0, L.importersPerLevel);
        await load(importers);
        let moved = false;
        for (const imp of importers) {
            const f = factsOf(imp);
            const re = f?.reexports.find((r) => input.resolve(r.spec, imp) === at && (r.kind !== 'named' || r.names?.some((n) => n.imported === names[names.length - 1])));
            if (!f || !re) continue;
            if (re.kind === 'ns') names.unshift(re.ns!);
            else if (re.kind === 'named') names[names.length - 1] = re.names!.find((n) => n.imported === names[names.length - 1])!.exported;
            at = imp;
            moved = true;
            break;
        }
        if (!moved) break;
    }
    return names.join('-');
}
