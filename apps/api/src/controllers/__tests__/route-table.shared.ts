import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

/**
 * The HTTP routes of every app that mounts the global session guard, read
 * from the source of the controllers: method, full path and whether the
 * handler (or its class) is marked `@Public()`.
 *
 * A path or a controller prefix the reader cannot resolve to a string is an
 * error, never a skipped route: a guard-rail built on this table must not have
 * a route it does not see.
 */

const REPO_ROOT = path.resolve(__dirname, '../../../../..');

/** Where controllers served behind the global session guard live. */
export const CONTROLLER_ROOTS = [
    'apps/api/src',
    'apps/webhooks/src',
    'libs',
] as const;

const SKIPPED_DIRS = new Set(['node_modules', 'dist', '__tests__']);

const HTTP_DECORATORS: Record<string, string> = {
    Get: 'GET',
    Post: 'POST',
    Put: 'PUT',
    Patch: 'PATCH',
    Delete: 'DELETE',
    All: 'ALL',
    Head: 'HEAD',
    Options: 'OPTIONS',
    Sse: 'GET',
};

export interface RouteEntry {
    /** `<file relative to the repository>#<handler>` */
    key: string;
    method: string;
    /** Full path, params kept as `:name`. */
    path: string;
    /** `@Public()` on the handler or on its class. */
    isPublic: boolean;
}

function listControllerFiles(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (SKIPPED_DIRS.has(entry.name)) continue;
            out.push(...listControllerFiles(full));
        } else if (entry.name.endsWith('.controller.ts')) {
            out.push(full);
        }
    }
    return out;
}

function stringConstants(source: ts.SourceFile): Map<string, string> {
    const out = new Map<string, string>();
    for (const statement of source.statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
            if (
                ts.isIdentifier(declaration.name) &&
                declaration.initializer &&
                ts.isStringLiteralLike(declaration.initializer)
            ) {
                out.set(declaration.name.text, declaration.initializer.text);
            }
        }
    }
    return out;
}

function pathsOf(
    node: ts.Expression | undefined,
    constants: Map<string, string>,
    where: string,
): string[] {
    if (!node) return [''];
    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isIdentifier(node) && constants.has(node.text)) {
        return [constants.get(node.text)!];
    }
    if (ts.isArrayLiteralExpression(node)) {
        return node.elements.flatMap((e) => pathsOf(e, constants, where));
    }
    if (ts.isObjectLiteralExpression(node)) {
        for (const property of node.properties) {
            if (
                ts.isPropertyAssignment(property) &&
                property.name.getText() === 'path'
            ) {
                return pathsOf(property.initializer, constants, where);
            }
        }
        return [''];
    }
    throw new Error(
        `route-table: cannot read the path of ${where} (${node.getText()}). ` +
            `Write it as a string, an array of strings or a string constant of the same file.`,
    );
}

function joinPath(base: string, sub: string): string {
    const parts = [base, sub]
        .map((p) => p.replace(/^\/+|\/+$/g, ''))
        .filter(Boolean);
    return '/' + parts.join('/');
}

function decoratorCalls(
    node: ts.HasDecorators,
): Array<{ name: string; call: ts.CallExpression }> {
    return (ts.getDecorators(node) ?? []).flatMap((d) =>
        ts.isCallExpression(d.expression)
            ? [{ name: d.expression.expression.getText(), call: d.expression }]
            : [],
    );
}

function routesOfFile(file: string): RouteEntry[] {
    const source = ts.createSourceFile(
        file,
        fs.readFileSync(file, 'utf8'),
        ts.ScriptTarget.Latest,
        true,
    );
    const constants = stringConstants(source);
    const relFile = path.relative(REPO_ROOT, file);
    const routes: RouteEntry[] = [];

    const visit = (node: ts.Node) => {
        if (ts.isClassDeclaration(node)) {
            const classDecorators = decoratorCalls(node);
            const controller = classDecorators.find(
                (d) => d.name === 'Controller',
            );
            if (controller) {
                const className = node.name?.text ?? '(anonymous)';
                const bases = pathsOf(
                    controller.call.arguments[0],
                    constants,
                    `${relFile} ${className}`,
                );
                const classIsPublic = classDecorators.some(
                    (d) => d.name === 'Public',
                );

                for (const member of node.members) {
                    if (!ts.isMethodDeclaration(member)) continue;
                    const decorators = decoratorCalls(member);
                    const handler = member.name.getText(source);
                    const isPublic =
                        classIsPublic ||
                        decorators.some((d) => d.name === 'Public');

                    for (const decorator of decorators) {
                        const method = HTTP_DECORATORS[decorator.name];
                        if (!method) continue;
                        const subs = pathsOf(
                            decorator.call.arguments[0],
                            constants,
                            `${relFile}#${handler}`,
                        );
                        for (const base of bases) {
                            for (const sub of subs) {
                                routes.push({
                                    key: `${relFile}#${handler}`,
                                    method,
                                    path: joinPath(base, sub),
                                    isPublic,
                                });
                            }
                        }
                    }
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return routes;
}

export function collectRouteTable(): RouteEntry[] {
    return CONTROLLER_ROOTS.flatMap((root) =>
        listControllerFiles(path.join(REPO_ROOT, root)),
    ).flatMap(routesOfFile);
}

/**
 * Whether a route path (params as `:name`, `*` as a tail) serves a concrete
 * request path, the way the HTTP router matches them: segment by segment.
 */
export function routeServesPath(
    routePath: string,
    requestPath: string,
): boolean {
    const route = routePath.split('/').filter(Boolean);
    const request = requestPath.split('/').filter(Boolean);
    for (let i = 0; i < route.length; i++) {
        const segment = route[i];
        if (segment.startsWith('*')) return true;
        if (i >= request.length) return false;
        if (segment.startsWith(':')) continue;
        if (segment.toLowerCase() !== request[i].toLowerCase()) return false;
    }
    return route.length === request.length;
}

/** The methods a request can carry to reach a handler declared for `method`. */
export function methodsReaching(method: string): string[] {
    if (method === 'ALL') {
        return ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
    }
    // The HTTP adapter answers HEAD with the GET handler of the same path.
    return method === 'GET' ? ['GET', 'HEAD'] : [method];
}
