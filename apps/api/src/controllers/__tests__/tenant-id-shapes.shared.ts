import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

/**
 * Where a handler takes an organization or a team id from the client, read
 * from the source: the `@Param` / `@Query` / `@Body` parameters of every HTTP
 * handler, and the declared type of each one followed through the DTOs it
 * names (classes, interfaces, type aliases, arrays, utility types).
 */

const REPO_ROOT = path.resolve(__dirname, '../../../../..');

const HTTP_DECORATORS = new Set([
    'Get',
    'Post',
    'Put',
    'Patch',
    'Delete',
    'All',
    'Head',
    'Options',
    'Sse',
]);

const INPUT_DECORATORS: Record<string, 'params' | 'query' | 'body'> = {
    Param: 'params',
    Query: 'query',
    Body: 'body',
};

/** A property that carries an organization or a team id, by its name. */
export const TENANT_ID_KEY =
    /^(organizationAndTeamData|org(ani[sz]ation)?_?ids?|\w*team_?ids?\w*|\w*organi[sz]ation_?ids?\w*)$/i;

const MAX_DEPTH = 6;

export interface TenantIdInput {
    /** `<controller file>#<handler>` */
    handler: string;
    source: 'params' | 'query' | 'body';
    /** Dotted path under the source; `[]` marks the items of an array. */
    keyPath: string;
}

export interface UnreadInput {
    handler: string;
    source: 'params' | 'query' | 'body';
    /** The type text the reader could not follow. */
    type: string;
}

interface Scope {
    file: string;
    source: ts.SourceFile;
}

const sourceCache = new Map<string, ts.SourceFile | null>();

function load(file: string): ts.SourceFile | null {
    if (!sourceCache.has(file)) {
        sourceCache.set(
            file,
            fs.existsSync(file)
                ? ts.createSourceFile(
                      file,
                      fs.readFileSync(file, 'utf8'),
                      ts.ScriptTarget.Latest,
                      true,
                  )
                : null,
        );
    }
    return sourceCache.get(file)!;
}

function resolveModule(from: string, specifier: string): string | null {
    let base: string;
    if (specifier.startsWith('.')) {
        base = path.resolve(path.dirname(from), specifier);
    } else if (specifier.startsWith('@libs/')) {
        base = path.join(REPO_ROOT, 'libs', specifier.slice('@libs/'.length));
    } else if (specifier.startsWith('@apps/')) {
        base = path.join(REPO_ROOT, 'apps', specifier.slice('@apps/'.length));
    } else {
        return null;
    }
    for (const candidate of [`${base}.ts`, path.join(base, 'index.ts')]) {
        if (fs.existsSync(candidate)) return candidate;
    }
    return null;
}

type Declaration =
    | ts.ClassDeclaration
    | ts.InterfaceDeclaration
    | ts.TypeAliasDeclaration
    | ts.EnumDeclaration;

function findDeclaration(
    scope: Scope,
    name: string,
    hops = 0,
): { scope: Scope; node: Declaration } | 'external' | null {
    for (const statement of scope.source.statements) {
        if (
            (ts.isClassDeclaration(statement) ||
                ts.isInterfaceDeclaration(statement) ||
                ts.isTypeAliasDeclaration(statement) ||
                ts.isEnumDeclaration(statement)) &&
            statement.name?.text === name
        ) {
            return { scope, node: statement };
        }
    }
    if (hops > 4) return null;
    for (const statement of scope.source.statements) {
        const isImport = ts.isImportDeclaration(statement);
        const isReExport =
            ts.isExportDeclaration(statement) && !!statement.moduleSpecifier;
        if (!isImport && !isReExport) continue;

        const specifier = (statement.moduleSpecifier as ts.StringLiteral).text;
        let imported: string | null = null;
        if (isImport) {
            const bindings = statement.importClause?.namedBindings;
            if (bindings && ts.isNamedImports(bindings)) {
                const hit = bindings.elements.find((e) => e.name.text === name);
                if (hit) imported = (hit.propertyName ?? hit.name).text;
            }
        } else if (ts.isExportDeclaration(statement)) {
            const clause = statement.exportClause;
            if (!clause)
                imported = name; // export * from
            else if (ts.isNamedExports(clause)) {
                const hit = clause.elements.find((e) => e.name.text === name);
                if (hit) imported = (hit.propertyName ?? hit.name).text;
            }
        }
        if (!imported) continue;

        const file = resolveModule(scope.file, specifier);
        if (!file) {
            if (isImport) return 'external';
            continue;
        }
        const source = load(file);
        if (!source) continue;
        const found = findDeclaration({ file, source }, imported, hops + 1);
        if (found) return found;
        if (isImport) return null;
    }
    return null;
}

/** Wrappers whose type arguments carry the shape. */
const TRANSPARENT = new Set([
    'Partial',
    'Required',
    'Readonly',
    'Omit',
    'Pick',
    'Array',
    'ReadonlyArray',
    'Promise',
    'NonNullable',
    'DeepPartial',
]);

/** Types with no property of their own that could name a tenant. */
const OPAQUE_LEAVES = new Set(['Date', 'Buffer', 'Object', 'Function']);

class Walker {
    readonly found: string[] = [];
    readonly unread: string[] = [];

    walkType(
        node: ts.TypeNode | undefined,
        scope: Scope,
        keyPath: string,
        depth: number,
        seen: Set<string>,
    ): void {
        if (!node || depth > MAX_DEPTH) return;

        if (ts.isParenthesizedTypeNode(node)) {
            return this.walkType(node.type, scope, keyPath, depth, seen);
        }
        if (ts.isArrayTypeNode(node)) {
            return this.walkType(
                node.elementType,
                scope,
                `${keyPath}[]`,
                depth,
                seen,
            );
        }
        if (ts.isUnionTypeNode(node) || ts.isIntersectionTypeNode(node)) {
            for (const part of node.types) {
                this.walkType(part, scope, keyPath, depth, seen);
            }
            return;
        }
        if (ts.isTypeLiteralNode(node)) {
            return this.walkMembers(node.members, scope, keyPath, depth, seen);
        }
        if (ts.isTypeReferenceNode(node)) {
            const name = node.typeName.getText();
            if (name === 'Record' || name === 'Map') {
                // Free-form keys: nothing a reader of types can list.
                if (keyPath) this.unread.push(`${keyPath}: ${node.getText()}`);
                else this.unread.push(node.getText());
                return;
            }
            if (TRANSPARENT.has(name)) {
                const [first] = node.typeArguments ?? [];
                const next =
                    name === 'Array' || name === 'ReadonlyArray'
                        ? `${keyPath}[]`
                        : keyPath;
                return this.walkType(first, scope, next, depth, seen);
            }
            if (OPAQUE_LEAVES.has(name)) return;

            const declaration = findDeclaration(scope, name);
            if (declaration === 'external') return; // a package type
            if (!declaration) {
                this.unread.push(
                    keyPath ? `${keyPath}: ${node.getText()}` : node.getText(),
                );
                return;
            }
            const id = `${declaration.scope.file}#${name}`;
            if (seen.has(id)) return;
            const next = new Set(seen).add(id);
            const target = declaration.node;
            if (ts.isEnumDeclaration(target)) return;
            if (ts.isTypeAliasDeclaration(target)) {
                return this.walkType(
                    target.type,
                    declaration.scope,
                    keyPath,
                    depth + 1,
                    next,
                );
            }
            for (const clause of target.heritageClauses ?? []) {
                for (const parent of clause.types) {
                    // `extends PartialType(Base)` and friends
                    const expression = parent.expression;
                    const base = ts.isCallExpression(expression)
                        ? expression.arguments[0]
                        : expression;
                    if (base && ts.isIdentifier(base)) {
                        this.walkType(
                            createTypeReference(base.text, declaration.scope),
                            declaration.scope,
                            keyPath,
                            depth + 1,
                            next,
                        );
                    }
                }
            }
            return this.walkMembers(
                target.members,
                declaration.scope,
                keyPath,
                depth + 1,
                next,
            );
        }
        if (node.kind === ts.SyntaxKind.AnyKeyword) {
            this.unread.push(keyPath ? `${keyPath}: any` : 'any');
        }
    }

    private walkMembers(
        members: ts.NodeArray<ts.TypeElement | ts.ClassElement>,
        scope: Scope,
        keyPath: string,
        depth: number,
        seen: Set<string>,
    ): void {
        for (const member of members) {
            if (
                !ts.isPropertySignature(member) &&
                !ts.isPropertyDeclaration(member)
            ) {
                continue;
            }
            const name = member.name.getText().replace(/^['"]|['"]$/g, '');
            const next = keyPath ? `${keyPath}.${name}` : name;
            if (TENANT_ID_KEY.test(name)) {
                this.found.push(next);
                continue;
            }
            this.walkType(member.type, scope, next, depth, seen);
        }
    }
}

function createTypeReference(name: string, scope: Scope): ts.TypeNode {
    // A synthesized node has no text: read it back from a tiny source instead.
    const source = ts.createSourceFile(
        scope.file,
        `type __T = ${name};`,
        ts.ScriptTarget.Latest,
        true,
    );
    return (source.statements[0] as ts.TypeAliasDeclaration).type;
}

function listControllerFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            return entry.name === '__tests__' ? [] : listControllerFiles(full);
        }
        return entry.name.endsWith('.controller.ts') ? [full] : [];
    });
}

export interface ControllerScan {
    /** Path relative to the controllers directory. */
    name: string;
    /** `@UseGuards(...)` names on the controller class. */
    classGuards: string[];
    /** `@Public()` on the class. */
    classIsPublic: boolean;
    handlers: Array<{
        name: string;
        guards: string[];
        isPublic: boolean;
        inputs: TenantIdInput[];
        unread: UnreadInput[];
    }>;
}

function guardNames(node: ts.HasDecorators): string[] {
    return (ts.getDecorators(node) ?? []).flatMap((d) =>
        ts.isCallExpression(d.expression) &&
        d.expression.expression.getText() === 'UseGuards'
            ? d.expression.arguments.map((a) => a.getText())
            : [],
    );
}

function hasDecorator(node: ts.HasDecorators, name: string): boolean {
    return (ts.getDecorators(node) ?? []).some(
        (d) =>
            ts.isCallExpression(d.expression) &&
            d.expression.expression.getText() === name,
    );
}

export function scanControllers(controllersDir: string): ControllerScan[] {
    const scans: ControllerScan[] = [];

    for (const file of listControllerFiles(controllersDir)) {
        const source = load(file)!;
        const scope: Scope = { file, source };
        const name = path.relative(controllersDir, file);

        const visit = (node: ts.Node) => {
            if (
                ts.isClassDeclaration(node) &&
                hasDecorator(node, 'Controller')
            ) {
                const scan: ControllerScan = {
                    name,
                    classGuards: guardNames(node),
                    classIsPublic: hasDecorator(node, 'Public'),
                    handlers: [],
                };

                for (const member of node.members) {
                    if (!ts.isMethodDeclaration(member)) continue;
                    const isHandler = (ts.getDecorators(member) ?? []).some(
                        (d) =>
                            ts.isCallExpression(d.expression) &&
                            HTTP_DECORATORS.has(
                                d.expression.expression.getText(),
                            ),
                    );
                    if (!isHandler) continue;

                    const handler = `${name}#${member.name.getText()}`;
                    const inputs: TenantIdInput[] = [];
                    const unread: UnreadInput[] = [];

                    for (const parameter of member.parameters) {
                        for (const decorator of ts.getDecorators(parameter) ??
                            []) {
                            if (!ts.isCallExpression(decorator.expression)) {
                                continue;
                            }
                            const from =
                                INPUT_DECORATORS[
                                    decorator.expression.expression.getText()
                                ];
                            if (!from) continue;

                            const [key] = decorator.expression.arguments;
                            const prefix =
                                key && ts.isStringLiteralLike(key)
                                    ? key.text
                                    : '';
                            if (key && !ts.isStringLiteralLike(key)) {
                                // @Body(new ValidationPipe()) and the like
                            }
                            if (prefix && TENANT_ID_KEY.test(prefix)) {
                                inputs.push({
                                    handler,
                                    source: from,
                                    keyPath: prefix,
                                });
                                continue;
                            }

                            const walker = new Walker();
                            const type =
                                parameter.type ??
                                createTypeReference('any', scope);
                            walker.walkType(type, scope, prefix, 0, new Set());
                            for (const keyPath of walker.found) {
                                inputs.push({ handler, source: from, keyPath });
                            }
                            for (const type of walker.unread) {
                                unread.push({ handler, source: from, type });
                            }
                        }
                    }

                    scan.handlers.push({
                        name: member.name.getText(),
                        guards: guardNames(member),
                        isPublic: hasDecorator(member, 'Public'),
                        inputs,
                        unread,
                    });
                }
                scans.push(scan);
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
    }
    return scans;
}
