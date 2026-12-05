import ts from 'typescript';

export interface ContractRepository {
    id: string;
    platform: string;
    host: string;
    fullName: string;
    revision: string;
}

export interface ContractLocation {
    repository: ContractRepository;
    file: string;
    line: number;
}

export interface RabbitContractFinding {
    exchange: string;
    routingKey: string;
    missing: string[];
    publisher: ContractLocation;
    subscriber: ContractLocation;
}

export interface RabbitContractReport {
    findings: RabbitContractFinding[];
    partial: boolean;
    repositoriesReviewed: number;
}

interface Endpoint extends ContractLocation {
    direction: 'publish' | 'subscribe';
    exchange: string;
    routingKey: string;
    fields: string[];
}

const rabbitPackage = '@golevelup/nestjs-rabbitmq';
const scopeFields = new Set(['tenantId', 'organizationId', 'workspaceId']);

function literal(node?: ts.Node) {
    return node &&
        ts.isStringLiteralLike(node) &&
        Buffer.byteLength(node.text) <= 255
        ? node.text
        : undefined;
}

type Strings = ReadonlyMap<string, string>;

function routeProperty(object: ts.ObjectLiteralExpression, name: string) {
    // A spread or computed name may replace either route component.
    if (
        object.properties.some(
            (p) => !p.name || ts.isComputedPropertyName(p.name),
        )
    )
        return undefined;
    const prop = object.properties.find(
        (p) => (literal(p.name) ?? p.name?.getText()) === name,
    );
    return prop && ts.isPropertyAssignment(prop)
        ? literal(prop.initializer)
        : undefined;
}

function amqpConnections(cls: ts.ClassDeclaration, imported: Strings) {
    const names = new Map<string, boolean>();
    for (const member of cls.members) {
        const props = ts.isConstructorDeclaration(member)
            ? member.parameters.filter((p) =>
                  ts.isParameterPropertyDeclaration(p, member),
              )
            : ts.isPropertyDeclaration(member)
              ? [member]
              : [];
        for (const prop of props) {
            if (
                prop.type &&
                imported.get(prop.type.getText()) === 'AmqpConnection'
            )
                names.set(prop.name.getText(), !ts.getDecorators(prop)?.length);
        }
    }
    return names;
}

function publishEndpoint(
    node: ts.CallExpression,
    connections: Map<string, boolean>,
) {
    if (
        !ts.isPropertyAccessExpression(node.expression) ||
        node.expression.name.text !== 'publish'
    )
        return;
    const receiver = node.expression.expression;
    if (
        !ts.isPropertyAccessExpression(receiver) ||
        receiver.expression.kind !== ts.SyntaxKind.ThisKeyword ||
        !connections.has(receiver.name.text)
    )
        return;
    if (!connections.get(receiver.name.text)) return null;
    const [ex, key, payload] = node.arguments;
    const exchange = literal(ex),
        routingKey = literal(key);
    if (
        exchange === undefined ||
        !routingKey ||
        !payload ||
        !ts.isObjectLiteralExpression(payload)
    )
        return null;
    const fields: string[] = [];
    for (const prop of payload.properties) {
        if (!prop.name || ts.isComputedPropertyName(prop.name)) return null;
        fields.push(literal(prop.name) ?? prop.name.getText());
    }
    return { exchange, routingKey, fields, direction: 'publish' as const };
}

/** A bare return or throw on a missing field prevents the following call
 * from consuming a message without that field. Other control flow is unknown. */
function rejectedField(statement: ts.Statement, parameter: string) {
    if (!ts.isIfStatement(statement) || statement.elseStatement) return;
    const test = statement.expression;
    if (
        !ts.isPrefixUnaryExpression(test) ||
        test.operator !== ts.SyntaxKind.ExclamationToken
    )
        return;
    const field = test.operand;
    if (
        !ts.isPropertyAccessExpression(field) ||
        !ts.isIdentifier(field.expression) ||
        field.expression.text !== parameter
    )
        return;
    const body = ts.isBlock(statement.thenStatement)
        ? statement.thenStatement.statements
        : [statement.thenStatement];
    if (
        body.length === 1 &&
        (ts.isThrowStatement(body[0]) ||
            (ts.isReturnStatement(body[0]) && !body[0].expression))
    )
        return field.name.text;
}

function consumerScope(method: ts.MethodDeclaration, imported: Strings) {
    const firstParameter = method.parameters[0];
    if (!firstParameter) return;
    const bindings = ts.getDecorators(firstParameter) ?? [];
    // A property selector, header or pipe changes what the parameter sees.
    // Only a plain parameter or the whole, untransformed payload is comparable.
    if (
        bindings.length &&
        !bindings.every(
            ({ expression }) =>
                ts.isCallExpression(expression) &&
                imported.get(expression.expression.getText()) ===
                    'RabbitPayload' &&
                expression.arguments.length === 0,
        )
    )
        return;
    if (
        !bindings.length &&
        method.parameters.slice(1).some((p) => ts.getDecorators(p)?.length)
    )
        return;
    const message = firstParameter.name;
    if (!ts.isIdentifier(message) || !method.body) return;
    const statements = method.body.statements;
    const guarded = new Set<string>();
    let index = 0;
    while (index < statements.length) {
        const field = rejectedField(statements[index], message.text);
        if (!field) break;
        guarded.add(field);
        index++;
    }
    const first = statements[index];
    if (
        !first ||
        !(ts.isReturnStatement(first) || ts.isExpressionStatement(first)) ||
        !first.expression
    )
        return;
    const operation = ts.isAwaitExpression(first.expression)
        ? first.expression.expression
        : first.expression;
    if (!ts.isCallExpression(operation)) return;
    const fields = new Set<string>();
    for (const arg of operation.arguments) {
        const values = ts.isObjectLiteralExpression(arg)
            ? arg.properties
                  .filter(ts.isPropertyAssignment)
                  .map((p) => p.initializer)
            : [arg];
        for (const value of values) {
            if (
                ts.isPropertyAccessExpression(value) &&
                ts.isIdentifier(value.expression) &&
                value.expression.text === message.text &&
                scopeFields.has(value.name.text)
            )
                fields.add(value.name.text);
        }
    }
    return fields.size
        ? {
              operation,
              fields: [...fields].filter((field) => !guarded.has(field)),
          }
        : undefined;
}

/** Read literal routes and payloads from source without loading repository code. */
export function readRabbitEndpoints(
    repository: ContractRepository,
    file: string,
    text: string,
): { endpoints: Endpoint[]; partial: boolean } {
    let partial = false;
    const source = ts.createSourceFile(
        file,
        text,
        ts.ScriptTarget.Latest,
        true,
    );
    const imported = new Map<string, string>();
    for (const statement of source.statements.filter(ts.isImportDeclaration)) {
        if (literal(statement.moduleSpecifier) !== rabbitPackage) continue;
        const bindings = statement.importClause?.namedBindings;
        if (!bindings || !ts.isNamedImports(bindings)) {
            partial = true;
            continue;
        }
        for (const binding of bindings.elements)
            imported.set(
                binding.name.text,
                (binding.propertyName ?? binding.name).text,
            );
    }
    const endpoints: Endpoint[] = [];
    const location = (node: ts.Node) => ({
        repository,
        file,
        line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
    });
    for (const cls of source.statements.filter(ts.isClassDeclaration)) {
        const connections = amqpConnections(cls, imported);
        for (const method of cls.members.filter(ts.isMethodDeclaration)) {
            if (!method.body) continue;
            const visit = (node: ts.Node) => {
                if (ts.isCallExpression(node)) {
                    const endpoint = publishEndpoint(node, connections);
                    if (endpoint === null) partial = true;
                    if (endpoint)
                        endpoints.push({ ...location(node), ...endpoint });
                }
                ts.forEachChild(node, visit);
            };
            visit(method.body);
            const scope = consumerScope(method, imported);
            for (const decorator of ts.getDecorators(method) ?? []) {
                const call = decorator.expression;
                if (
                    !ts.isCallExpression(call) ||
                    imported.get(call.expression.getText()) !==
                        'RabbitSubscribe'
                )
                    continue;
                const options = call.arguments[0];
                if (
                    !scope ||
                    !options ||
                    !ts.isObjectLiteralExpression(options)
                ) {
                    partial = true;
                    continue;
                }
                if (
                    options.properties.some((p) => {
                        const key = literal(p.name) ?? p.name?.getText();
                        return [
                            'connection',
                            'deserializer',
                            'batchOptions',
                            'bindings',
                        ].includes(key ?? '');
                    })
                ) {
                    partial = true;
                    continue;
                }
                const exchange = routeProperty(options, 'exchange'),
                    routingKey = routeProperty(options, 'routingKey');
                if (exchange !== undefined && routingKey)
                    endpoints.push({
                        ...location(scope.operation),
                        direction: 'subscribe',
                        exchange,
                        routingKey,
                        fields: scope.fields,
                    });
                else partial = true;
            }
        }
    }
    return { endpoints, partial };
}

export function compareRabbitContracts(
    origin: Endpoint[],
    linked: Endpoint[],
    limit = Infinity,
): RabbitContractFinding[] {
    const findings: RabbitContractFinding[] = [];
    for (const [senders, receivers] of [
        [origin, linked],
        [linked, origin],
    ]) {
        for (const publisher of senders.filter(
            (p) => p.direction === 'publish',
        )) {
            for (const subscriber of receivers) {
                if (subscriber.direction !== 'subscribe') continue;
                if (
                    publisher.exchange !== subscriber.exchange ||
                    publisher.routingKey !== subscriber.routingKey
                )
                    continue;
                const missing = subscriber.fields.filter(
                    (field) => !publisher.fields.includes(field),
                );
                if (missing.length) {
                    const { exchange, routingKey } = publisher;
                    const where = ({
                        repository,
                        file,
                        line,
                    }: ContractLocation) => ({ repository, file, line });
                    findings.push({
                        exchange,
                        routingKey,
                        missing,
                        publisher: where(publisher),
                        subscriber: where(subscriber),
                    });
                    if (findings.length >= limit) return findings;
                }
            }
        }
    }
    return findings;
}
