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
    repositoriesReviewed?: number;
    serviceLinks?: import('./service-contracts').ServiceLink[];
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
    rabbitImported: boolean,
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
        // A publish on a receiver whose type is not read (an untyped
        // `this.bus`, a local, an injected wrapper) may be a RabbitMQ
        // publisher: unknown, so the file's coverage is partial.
        return rabbitImported ? null : undefined;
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
    // Classes inside namespaces and modules hold endpoints too.
    const classes: ts.ClassDeclaration[] = [];
    const collect = (node: ts.Node) => {
        if (ts.isClassDeclaration(node)) classes.push(node);
        else if (
            ts.isModuleDeclaration(node) ||
            ts.isModuleBlock(node) ||
            ts.isSourceFile(node)
        )
            ts.forEachChild(node, collect);
    };
    collect(source);
    for (const cls of classes) {
        const connections = amqpConnections(cls, imported);
        for (const method of cls.members.filter(ts.isMethodDeclaration)) {
            if (!method.body) continue;
            const visit = (node: ts.Node) => {
                if (ts.isCallExpression(node)) {
                    const endpoint = publishEndpoint(
                        node,
                        connections,
                        imported.size > 0,
                    );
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

/**
 * Whether a topic binding receives a routing key: `*` is exactly one word,
 * `#` zero or more. A literal binding is the key itself.
 */
export function topicMatches(binding: string, key: string): boolean {
    const pattern = binding.split('.');
    const words = key.split('.');
    // Table over (pattern word, key word): linear in their product, so a
    // binding of repeated `#` from the repository cannot backtrack
    // exponentially. Both are literals of at most 255 bytes.
    // can[i][j]: pattern from i matches key from j.
    const can = Array.from({ length: pattern.length + 1 }, () =>
        new Array<boolean>(words.length + 1).fill(false),
    );
    can[pattern.length][words.length] = true;
    for (let i = pattern.length - 1; i >= 0; i--) {
        for (let j = words.length; j >= 0; j--) {
            can[i][j] =
                pattern[i] === '#'
                    ? can[i + 1][j] || (j < words.length && can[i][j + 1])
                    : j < words.length &&
                      (pattern[i] === '*' || pattern[i] === words[j]) &&
                      can[i + 1][j + 1];
        }
    }
    return can[0][0];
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
        // Subscribers by exchange: each publisher reads only its exchange's.
        const byExchange = new Map<string, Endpoint[]>();
        for (const r of receivers) {
            if (r.direction !== 'subscribe') continue;
            const list = byExchange.get(r.exchange) ?? [];
            list.push(r);
            byExchange.set(r.exchange, list);
        }
        for (const publisher of senders.filter(
            (p) => p.direction === 'publish',
        )) {
            for (const subscriber of byExchange.get(publisher.exchange) ?? []) {
                if (!topicMatches(subscriber.routingKey, publisher.routingKey))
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
