import { declarations, serviceLinks } from './service-contracts';

const file = (id: string, path = 'catalog-info.yaml') => ({
    repository: {
        id,
        platform: 'GITHUB',
        host: 'example.test',
        fullName: 'org/' + id,
        revision: 'abc',
    },
    file: path,
});
const catalog = (id: string, spec: string, namespace = 'default') =>
    declarations(
        file(id),
        `
apiVersion: backstage.io/v1alpha1
kind: Component
metadata: { name: ${id}, namespace: ${namespace} }
spec: ${spec}
`,
    );

it('resolves explicit service and API dependencies in both directions within a namespace', () => {
    const client = catalog(
        'client',
        '{consumesApis: [orders], dependsOn: ["component:default/backend"]}',
    );
    const backend = catalog('backend', '{providesApis: [orders]}');
    expect(serviceLinks(backend, client, 10)).toEqual(
        expect.arrayContaining([
            { kind: 'consumesApi', from: file('client'), to: file('backend') },
            { kind: 'dependsOn', from: file('client'), to: file('backend') },
        ]),
    );
    expect(serviceLinks(client, backend, 1)).toHaveLength(1);
    expect(
        serviceLinks(
            client,
            catalog('backend', '{providesApis: [orders]}', 'other'),
            10,
        ),
    ).toEqual([]);
    expect(serviceLinks(client, client, 10)).toEqual([]);
});
it.each([
    ['OpenAPI', 'api.json', '{"openapi":"3.1.0","info":{},"paths":{}}'],
    ['AsyncAPI', 'events.yaml', 'asyncapi: 3.0.0\ninfo: {}\nchannels: {}'],
    ['gRPC', 'orders.proto', 'syntax = "proto3";\nservice Orders {}'],
])(
    'reports shared %s documents without inferring calls or equating different revisions',
    (kind, path, text) => {
        const a = declarations(file('a', path), text);
        const b = declarations(file('b', path), text);
        expect(serviceLinks(a, b, 5)).toEqual([
            { kind, from: file('a', path), to: file('b', path) },
        ]);
        expect(
            serviceLinks(a, declarations(file('b', path), text + '\n'), 5),
        ).toEqual([]);
    },
);
