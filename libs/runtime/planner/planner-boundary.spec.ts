import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const coreFiles = ['index.ts', 'test-planner.agent.ts', 'intent-author.ts', 'change-brief.ts', 'code-search.ts', 'file-window.ts', 'plan-without-model.ts', 'repo-reader.ts', 'environment-notes.ts', 'import-graph/reach.ts', 'import-graph/resolve.ts', 'import-graph/routes.ts'];

describe('planner core dependency boundary', () => {
    it('is available independently of the product API and model credentials', () => {
        expect(coreFiles.filter(file => !existsSync(join(__dirname, file)))).toEqual([]);
        for (const file of coreFiles) {
            const tree = ts.createSourceFile(file, readFileSync(join(__dirname, file), 'utf8'), ts.ScriptTarget.Latest, true);
            const imports: string[] = [];
            const visit = (node: ts.Node) => {
                if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
                    imports.push(node.moduleSpecifier.text);
                }
                if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
                    imports.push(...node.arguments.filter(ts.isStringLiteral).map(arg => arg.text));
                }
                ts.forEachChild(node, visit);
            };
            visit(tree);
            const forbidden = imports.filter(path => /(?:^|\/)api(?:\/|$)|recipe-author|git-repo|byok|@libs\/llm|@nestjs|(?:node:)?(?:fs(?:\/promises)?|child_process)$/.test(path));
            expect({ file, forbidden }).toEqual({ file, forbidden: [] });
        }
    });

    it('the intent author reads no repository, search, file window or diff: its expected values never come from the code', () => {
        const tree = ts.createSourceFile('intent-author.ts', readFileSync(join(__dirname, 'intent-author.ts'), 'utf8'), ts.ScriptTarget.Latest, true);
        const imports = tree.statements.filter(ts.isImportDeclaration).map((d) => (d.moduleSpecifier as ts.StringLiteral).text);
        expect(imports.filter((p) => /repo-reader|code-search|file-window|import-graph|entry-points\/extract|test-planner/.test(p))).toEqual([]);
    });
});
