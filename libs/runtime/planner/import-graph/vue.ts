import ts from 'typescript';

// Vue single-file components and vue-router route tables (docs §9.8). A
// `.vue` file's imports sit in its `<script>` and `<script setup>` blocks; the
// template imports nothing. A vue-router table is an array of route records
// (`{ path, component, children }`): each record's component, lazy
// (`() => import('x.vue')`) or imported by name, is the page that route
// renders, so a changed component reaches the route whose page imports it, not
// every route of the table. Nested `children` paths join their parent's; a
// path that starts with `/` is absolute (router.vuejs.org, "Nested Routes").
// File content is untrusted: blocks and records are bounded, and the table is
// read by TypeScript's parser, never run.

export const VUE_LIMITS = {
    /** Script blocks read from one component. */
    scriptBlocks: 4,
    /** Route records read from one table. */
    records: 600,
    /** Route paths kept per component of a table. */
    routesPerComponent: 8,
} as const;

const SCRIPT_BLOCK = /<script\b[^>]{0,300}>([\s\S]*?)<\/script\s{0,10}>/gi;
const VUE_ROUTER = /\bfrom\s{1,4}['"]vue-router['"]|\brequire\(\s{0,4}['"]vue-router['"]\s{0,4}\)/;
/** A catch-all (`/:pathMatch(.*)*`) renders whatever no other route does: no way in for one component. */
const CATCH_ALL = /\(\.\*\)/;

export const isVueFile = (path: string) => path.endsWith('.vue');

/** The script of a `.vue` file (its `<script>` blocks joined); the text itself for any other file. */
export function scriptOf(path: string, text: string): string {
    if (!isVueFile(path)) return text;
    const out: string[] = [];
    for (const m of text.matchAll(SCRIPT_BLOCK)) {
        out.push(m[1]);
        if (out.length >= VUE_LIMITS.scriptBlocks) break;
    }
    return out.join('\n');
}

const join = (prefix: string, path: string) =>
    path.startsWith('/') ? '/' + path.replace(/^\/+|\/+$/g, '') : '/' + [prefix, path].map((p) => p.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/');

const textOf = (n: ts.Node | undefined) => (n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : undefined);

function propertyOf(obj: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
    for (const p of obj.properties) if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name) return p.initializer;
    return undefined;
}

/** The specifier of `import('x')` inside a lazy component (`() => import('x')`, `() => import('x').then(...)`), or undefined. */
function lazySpecifierOf(n: ts.Node): string | undefined {
    let found: string | undefined;
    const visit = (c: ts.Node): void => {
        if (found !== undefined) return;
        if (ts.isCallExpression(c) && c.expression.kind === ts.SyntaxKind.ImportKeyword) {
            found = textOf(c.arguments[0]);
            return;
        }
        ts.forEachChild(c, visit);
    };
    visit(n);
    return found;
}

/**
 * The routes (`GET /path`) of a vue-router table, by the specifier of the
 * component each one renders; undefined when the file imports nothing from
 * vue-router. A record's `component` and `components` values count, lazy or
 * imported by name; a redirect-only record renders nothing.
 */
export function vueRouterRoutes(path: string, text: string): Map<string, string[]> | undefined {
    const script = scriptOf(path, text);
    if (!VUE_ROUTER.test(script)) return undefined;
    let sf: ts.SourceFile;
    try {
        sf = ts.createSourceFile(isVueFile(path) ? `${path}.ts` : path, script, ts.ScriptTarget.Latest, false, /\.[cm]?[jt]sx$/.test(path) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    } catch {
        return undefined;
    }
    // Local name -> specifier, for components imported by name.
    const imported = new Map<string, string>();
    for (const s of sf.statements) {
        if (!ts.isImportDeclaration(s) || !ts.isStringLiteral(s.moduleSpecifier) || !s.importClause) continue;
        const spec = s.moduleSpecifier.text;
        if (s.importClause.name) imported.set(s.importClause.name.text, spec);
        const b = s.importClause.namedBindings;
        if (b && ts.isNamedImports(b)) for (const e of b.elements) imported.set(e.name.text, spec);
    }
    const out = new Map<string, string[]>();
    let records = 0;
    const add = (spec: string | undefined, route: string) => {
        if (!spec || CATCH_ALL.test(route)) return;
        const list = out.get(spec) ?? [];
        if (!list.includes(`GET ${route}`) && list.length < VUE_LIMITS.routesPerComponent) list.push(`GET ${route}`);
        out.set(spec, list);
    };
    const specOf = (v: ts.Expression): string | undefined => (ts.isIdentifier(v) ? imported.get(v.text) : lazySpecifierOf(v));
    const visit = (node: ts.Node, prefix: string): void => {
        if (records >= VUE_LIMITS.records) return;
        if (ts.isObjectLiteralExpression(node)) {
            const p = textOf(propertyOf(node, 'path'));
            if (p !== undefined) {
                records++;
                const route = join(prefix, p);
                const component = propertyOf(node, 'component');
                if (component) add(specOf(component), route);
                const components = propertyOf(node, 'components');
                if (components && ts.isObjectLiteralExpression(components))
                    for (const c of components.properties) if (ts.isPropertyAssignment(c)) add(specOf(c.initializer), route);
                const children = propertyOf(node, 'children');
                if (children) visit(children, route);
                return;
            }
        }
        ts.forEachChild(node, (c) => visit(c, prefix));
    };
    visit(sf, '');
    return out;
}
