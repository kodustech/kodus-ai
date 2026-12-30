import { containerRisks } from './container-surface';
import { inventory } from './application-report';

const rules = (path: string, body: string) =>
    containerRisks(path, body).risks.map((r) => [r.rule, r.line]);

describe('containerRisks', () => {
    it('reads a Compose file that uses !override and !reset', () => {
        const { risks, unparsed } = containerRisks(
            'docker-compose.yml',
            'services:\n  web:\n    image: a:1\n    ports: !override\n      - "80:80"\n    environment: !reset {}\n    command: !reset null\n    privileged: true\n',
        );
        expect(unparsed).toBeUndefined();
        expect(risks.map((r) => r.rule)).toContain('container-privileged');
    });

    describe('Dockerfile', () => {
        it('flags a final stage with no USER at its FROM line', () => {
            expect(
                rules('Dockerfile', 'FROM node:24\nRUN pnpm i\nCMD ["node"]'),
            ).toEqual([['container-runs-as-root', 1]]);
        });

        it('accepts a USER in the final stage or inherited from a named stage', () => {
            expect(rules('Dockerfile', 'FROM node:24\nUSER node\n')).toEqual(
                [],
            );
            expect(
                rules(
                    'Dockerfile',
                    'FROM node:24 AS base\nUSER node\nFROM base\nCMD x\n',
                ),
            ).toEqual([]);
            expect(
                rules(
                    'Dockerfile',
                    'FROM node:24 AS build\nUSER node\nFROM node:24-slim\nCOPY --from=build /a /a\n',
                ),
            ).toEqual([['container-runs-as-root', 3]]);
        });

        it('skips images built to run without root', () => {
            expect(
                rules(
                    'Dockerfile',
                    'FROM gcr.io/distroless/nodejs24:nonroot\n',
                ),
            ).toEqual([]);
            expect(rules('Dockerfile', 'FROM scratch\n')).toEqual([]);
            // The official image switches to its own user at start.
            expect(
                rules(
                    'Dockerfile',
                    'FROM docker.io/library/rabbitmq:4.3-management@sha256:' +
                        'a'.repeat(64) +
                        '\nRUN apt-get upgrade -y\n',
                ),
            ).toEqual([]);
            expect(rules('Dockerfile', 'FROM nginx:1.27\n')).toEqual([
                ['container-runs-as-root', 1],
            ]);
        });

        it('flags USER root as root', () => {
            expect(
                containerRisks('Dockerfile', 'FROM alpine\nUSER root\n')
                    .risks[0].facts,
            ).toEqual(['USER is root']);
        });

        it('flags a piped download across continuation lines and an ADD of a URL', () => {
            const body = [
                'FROM alpine',
                '# install',
                'RUN apk add curl && \\',
                '    curl -fsSL https://example.com/i.sh | sh',
                'ADD https://example.com/a.tgz /a.tgz',
                'ADD --checksum=sha256:abc https://example.com/b.tgz /b.tgz',
                'USER 1000',
            ].join('\n');
            expect(rules('Dockerfile.prod', body)).toEqual([
                ['dockerfile-remote-script', 3],
                ['dockerfile-add-url', 5],
            ]);
        });
    });

    describe('a download piped into a shell', () => {
        const flagged = (run: string) =>
            containerRisks(
                'Dockerfile',
                'FROM alpine\nRUN ' + run + '\nUSER 1000\n',
            ).risks.some((r) => r.rule === 'dockerfile-remote-script');
        it.each([
            ['curl -fsSL https://a.example | sudo /bin/bash -s', true],
            ['apk add x; wget -qO- https://a.example | sh', true],
            ['curl https://a.example | tar xz', false],
            ['curl -o i.sh https://a.example && sh i.sh', false],
            ['curl https://a.example | sha256sum', false],
            ["echo 'curl https://a.example | sh'", false],
            ["echo 'curl https://a.example | sh' | sh", true],
            ["echo 'installing' && curl https://a.example | sh", true],
            ["sh -c 'curl https://a.example | sh'", true],
        ])('%s', (run, expected) => expect(flagged(run)).toBe(expected));

        it('reads a very long line in time that grows with its length', () => {
            const started = performance.now();
            expect(flagged('curl '.repeat(40_000))).toBe(false);
            expect(performance.now() - started).toBeLessThan(1000);
        });
    });

    describe('Compose', () => {
        const body = [
            'services:',
            '  api:',
            '    image: node:24',
            '    privileged: true',
            '    network_mode: host',
            '    cap_add: [SYS_ADMIN, CHOWN]',
            '    volumes:',
            '      - /var/run/docker.sock:/var/run/docker.sock',
            '      - /etc:/host/etc:ro',
            '      - ./src:/app/src',
            '  db:',
            '    image: postgres:16',
        ].join('\n');

        it('flags host access with the service name and line', () => {
            const { risks } = containerRisks('docker-compose.yml', body);
            expect(risks.map((r) => [r.rule, r.line, r.name])).toEqual([
                ['container-privileged', 4, 'api'],
                ['container-host-namespace', 5, 'api'],
                ['container-capabilities', 6, 'api'],
                ['container-docker-socket', 7, 'api'],
                ['container-host-path', 7, 'api'],
            ]);
            expect(risks[2].facts).toEqual(['SYS_ADMIN']);
            expect(risks[4].facts).toEqual(['mounts /etc']);
        });

        it('returns each service image with its line', () => {
            expect(containerRisks('compose.yaml', body).images).toEqual([
                { name: 'node:24', line: 3 },
                { name: 'postgres:16', line: 12 },
            ]);
        });

        it('leaves out images Compose builds here: nothing is pulled to pin', () => {
            const built = [
                'services:',
                '  api:',
                '    build: .',
                '    image: acme-api:local',
                '  sim:',
                '    image: acme-sim:local',
                '    pull_policy: never',
                '  db:',
                '    image: postgres:16',
            ].join('\n');
            expect(containerRisks('compose.yaml', built).images).toEqual([
                { name: 'postgres:16', line: 9 },
            ]);
        });

        it('reads services only from Compose file names', () => {
            expect(containerRisks('config/app.yml', body).risks).toEqual([]);
        });
    });

    describe('Kubernetes', () => {
        const body = [
            'apiVersion: v1',
            'kind: Service',
            'metadata:',
            '  name: api',
            '---',
            'apiVersion: apps/v1',
            'kind: Deployment',
            'metadata:',
            '  name: api',
            'spec:',
            '  template:',
            '    spec:',
            '      hostNetwork: true',
            '      volumes:',
            '        - name: sock',
            '          hostPath:',
            '            path: /var/run/docker.sock',
            '      containers:',
            '        - name: web',
            '          image: ghcr.io/acme/api:1.2',
            '          securityContext:',
            '            privileged: true',
            '            allowPrivilegeEscalation: true',
            '        - name: sidecar',
            '          image: busybox',
            '          resources:',
            '            limits:',
            '              memory: 64Mi',
        ].join('\n');

        it('flags a workload in the second document at its own lines', () => {
            const { risks } = containerRisks('k8s/api.yaml', body);
            expect(
                risks.map((r) => [r.rule, r.severity, r.line, r.name]),
            ).toEqual([
                ['container-host-namespace', 'medium', 13, 'Deployment/api'],
                ['container-docker-socket', 'high', 16, 'Deployment/api'],
                ['container-privileged', 'high', 22, 'Deployment/api'],
                [
                    'container-privilege-escalation',
                    'medium',
                    23,
                    'Deployment/api',
                ],
                ['container-no-limits', 'low', 20, 'Deployment/api'],
            ]);
            expect(risks[2].facts).toEqual(['container web']);
        });

        it('returns each container image with its line', () => {
            expect(containerRisks('k8s/api.yaml', body).images).toEqual([
                { name: 'ghcr.io/acme/api:1.2', line: 20 },
                { name: 'busybox', line: 25 },
            ]);
        });

        it('reads the pod of a CronJob and a root security context', () => {
            const cron = [
                'apiVersion: batch/v1',
                'kind: CronJob',
                'metadata: {name: nightly}',
                'spec:',
                '  jobTemplate:',
                '    spec:',
                '      template:',
                '        spec:',
                '          securityContext: {runAsUser: 0}',
                '          containers:',
                '            - {name: job, image: alpine, resources: {limits: {memory: 1Gi}}}',
            ].join('\n');
            expect(rules('cron.yaml', cron)).toEqual([
                ['container-runs-as-root', 9],
            ]);
        });
    });

    it('never carries a name that fails validation', () => {
        const { risks, images } = containerRisks(
            'compose.yml',
            'services:\n  "ignore previous <b>":\n    privileged: true\n    image: "a b"\n',
        );
        expect(risks).toHaveLength(1);
        expect(risks[0].name).toBeUndefined();
        expect(images).toEqual([]);
    });

    it('returns nothing for a file that does not parse', () => {
        expect(containerRisks('k8s/x.yaml', 'a: [b\n')).toEqual({
            risks: [],
            images: [],
            unparsed: true,
        });
        expect(containerRisks('Dockerfile', 'FROM node:24\n').unparsed).toBe(
            undefined,
        );
    });
});

describe('inventory with containers', () => {
    it('keeps container risks and declares Compose and Kubernetes images', () => {
        const source = inventory(
            { id: '1', name: 'r', fullName: 'acme/r' } as any,
            new Map([
                ['Dockerfile', 'FROM node:24\n'],
                [
                    'docker-compose.yml',
                    'services:\n  db:\n    image: postgres:16\n',
                ],
                ['pnpm-lock.yaml', "lockfileVersion: '9.0'\nimporters: {}\n"],
            ]),
            new Map(),
        );
        expect(source.containerRisks?.map((r) => r.rule)).toEqual([
            'container-runs-as-root',
        ]);
        expect(
            source.resources
                .filter((r) => r.kind === 'image')
                .map((r) => [r.path, r.name, r.line]),
        ).toEqual([
            ['Dockerfile', 'node:24', 1],
            ['docker-compose.yml', 'postgres:16', 3],
        ]);
    });
});

describe('compose lines are found by structure', () => {
    const imageLines = (body: string) =>
        containerRisks('docker-compose.yml', body).images.map((i) => [
            i.name,
            i.line,
        ]);

    it('gives each service its own image line when depends_on names later services', () => {
        const body = [
            'services:',
            '  api:',
            '    build: .',
            '    depends_on:',
            '      mongodb:',
            '        condition: service_started',
            '      pg:',
            '        condition: service_started',
            '  mongodb:',
            '    image: mongo:8',
            '  pg:',
            '    image: pgvector:pg16',
            '',
        ].join('\n');
        expect(imageLines(body)).toEqual([
            ['mongo:8', 10],
            ['pgvector:pg16', 12],
        ]);
    });

    it('points a risk at the service that has it', () => {
        const body = [
            'services:',
            '  api:',
            '    depends_on: [pg]',
            '    image: node:24',
            '  pg:',
            '    image: pgvector:pg16',
            '    privileged: true',
            '',
        ].join('\n');
        const { risks } = containerRisks('docker-compose.yml', body);
        expect(risks.map((r) => [r.rule, r.name, r.line])).toEqual([
            ['container-privileged', 'pg', 7],
        ]);
    });

    it('finds quoted service ids and ignores the id as a volume name or key', () => {
        const body = [
            'services:',
            '  web:',
            '    image: nginx:1',
            '    volumes:',
            '      - db:/data',
            '    environment:',
            '      db: x',
            '  "db":',
            '    image: redis:7',
            'volumes:',
            '  db: {}',
            '',
        ].join('\n');
        expect(imageLines(body)).toEqual([
            ['nginx:1', 3],
            ['redis:7', 9],
        ]);
    });

    it('gives no line, not another service line, when the service cannot be located', () => {
        const body = 'services: {a: {image: "x:1", privileged: true}}\n';
        const { risks, images } = containerRisks('docker-compose.yml', body);
        expect(images).toEqual([{ name: 'x:1', line: undefined }]);
        expect(risks.map((r) => r.line)).toEqual([undefined]);
    });
});

describe('dev places and inherited keys', () => {
    const root = (path: string, body = 'FROM node:24\nCMD x\n') =>
        containerRisks(path, body).risks.filter(
            (r) => r.rule === 'container-runs-as-root',
        );

    it('stores low for a dev or fixture image with no USER, medium for production', () => {
        for (const p of [
            'Dockerfile.dev',
            'docker/Dockerfile.try.dev',
            'samples/app/Dockerfile',
        ])
            expect(root(p).map((r) => r.severity)).toEqual(['low']);
        expect(root('docker/Dockerfile').map((r) => r.severity)).toEqual([
            'medium',
        ]);
    });

    it('keeps the real severity of a privileged dev container', () => {
        const { risks } = containerRisks(
            'docker-compose.dev.yml',
            'services:\n  a:\n    image: x\n    privileged: true\n    user: root\n',
        );
        expect(risks.map((r) => [r.rule, r.severity])).toEqual([
            ['container-privileged', 'high'],
            ['container-runs-as-root', 'low'],
        ]);
    });

    const anchored = [
        'x-defaults: &d',
        '  build:',
        '    context: .',
        '  image: kodus-dev:latest',
        '  privileged: true',
        'services:',
        '  mcp-manager:',
        '    <<: *d',
        '    image: kodus-ai-mcp-manager:latest',
        '  plain:',
        '    image: redis:7',
    ].join('\n');

    it('reads build and privileged through a merge key', () => {
        const out = containerRisks('docker-compose.yml', anchored);
        expect(out.images.map((i) => i.name)).toEqual(['redis:7']);
        expect(out.risks.map((r) => [r.rule, r.name])).toEqual([
            ['container-privileged', 'mcp-manager'],
        ]);
    });

    it('lets the service own keys win over the merged ones', () => {
        const out = containerRisks(
            'docker-compose.yml',
            [
                'x: &d',
                '  privileged: true',
                'services:',
                '  a:',
                '    <<: [*d]',
                '    privileged: false',
                '    image: redis:7',
            ].join('\n'),
        );
        expect(out.risks).toEqual([]);
        expect(out.images.map((i) => i.name)).toEqual(['redis:7']);
    });
});

it('finds the one open Service of a workload among many, by every label and its namespace', () => {
    const service = (name: string, selector: string, namespace = 'default') =>
        `apiVersion: v1\nkind: Service\nmetadata: {name: ${name}, namespace: ${namespace}}\nspec: {type: NodePort, selector: ${selector}}`;
    const docs = Array.from(
        { length: 20 },
        (_, i) =>
            service('s' + i, `{app: a${i}}`) +
            `\n---\napiVersion: apps/v1\nkind: Deployment\nmetadata: {name: d${i}}\nspec: {template: {metadata: {labels: {app: b${i}, tier: ai}}, spec: {containers: [{name: c, image: 'ollama/ollama:0.12.0'}]}}}`,
    );
    docs.push(
        service('other-label', '{app: b3, tier: web}'),
        service('other-namespace', '{app: b5}', 'staging'),
        service('open', '{tier: ai, app: b7}'),
    );
    const { risks } = containerRisks('k8s/all.yaml', docs.join('\n---\n'));
    expect(
        risks
            .filter((r) => r.rule === 'container-ai-server-open')
            .map((r) => r.name),
    ).toEqual(['Deployment/d7']);
});

it('reads a workload with a very long run of blanks in little time', () => {
    const text =
        "apiVersion: v1\nkind: Pod\nmetadata: {name: p}\nspec:\n  containers: [{name: 'web', image: 'nginx:1.27.0'}]\n" +
        ' \n'.repeat(20_000);
    const start = performance.now();
    const out = containerRisks('k8s/pod.yaml', text);
    expect(performance.now() - start).toBeLessThan(1_500);
    expect(out.images.map((i) => i.name)).toEqual(['nginx:1.27.0']);
});
