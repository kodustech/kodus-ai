import { parseToObject } from 'hcl2-parser';
import { containerRisks } from './container-surface';
import { containerIssues } from './repository-checks';
import { terraformRisks } from './terraform-surface';

const open = (path: string, body: string) =>
    containerRisks(path, body).risks.filter(
        (r) => r.rule === 'container-ai-server-open',
    );
const service = (lines: string) =>
    'services:\n  ai:\n' +
    lines
        .trim()
        .split('\n')
        .map((l) => '    ' + l)
        .join('\n') +
    '\n';
const compose = (lines: string) => open('docker-compose.yml', service(lines));

describe('AI servers open to whoever reaches them', () => {
    it('flags a model server with no sign-in published on every interface, with its line', () => {
        expect(
            compose(`image: ollama/ollama:0.12.0\nports:\n  - "11434:11434"`),
        ).toEqual([
            {
                rule: 'container-ai-server-open',
                severity: 'medium',
                path: 'docker-compose.yml',
                line: 4,
                name: 'ai',
                facts: [
                    'Ollama',
                    'its port is published on every network interface',
                    'it has no sign-in of its own',
                ],
            },
        ]);
    });

    it.each([
        ['"0.0.0.0:11434:11434"', 1],
        ['"[::]:11434:11434"', 1],
        ['11434', 1],
        ['"11434/tcp"', 1],
        ['"${PORT:-11434}:11434"', 1],
        ['{ target: 11434, published: 80 }', 1],
        ['"127.0.0.1:11434:11434"', 0],
        ['"127.0.0.1::11434"', 0],
        ['"[::1]:11434:11434"', 0],
        ['"10.0.0.4:11434:11434"', 0],
        ['"${BIND:-127.0.0.1}:11434:11434"', 0],
        // Where it binds is not in the file: not known, not said.
        ['"${BIND}:11434:11434"', 0],
        ['{ target: 11434, published: 80, host_ip: 127.0.0.1 }', 0],
    ])('reads the port %s', (port, count) => {
        expect(
            compose(`image: ollama/ollama\nports:\n  - ${port}`),
        ).toHaveLength(count);
    });

    it('says nothing of a server only other containers reach', () => {
        expect(compose('image: ollama/ollama')).toEqual([]);
        expect(compose('image: ollama/ollama\nexpose:\n  - 11434')).toEqual([]);
    });

    it("counts the host's network as published", () => {
        expect(
            compose('image: ollama/ollama\nnetwork_mode: host')[0].facts?.[1],
        ).toBe("it uses the host's network");
    });

    const published = '\nports:\n  - "8080:8080"';
    it('stays quiet when a key is set, or may be set in a file it does not show', () => {
        const image = 'image: ghcr.io/ggml-org/llama.cpp:server-cuda';
        expect(compose(image + published)).toHaveLength(1);
        for (const keyed of [
            '\nenvironment:\n  LLAMA_API_KEY: ${LLAMA_API_KEY}',
            '\nenvironment:\n  - LLAMA_API_KEY',
            '\ncommand: ["--api-key", "x"]',
            '\ncommand: --port 8080 --api-key=x',
            '\nenv_file: .env',
        ])
            expect(compose(image + published + keyed)).toEqual([]);
        // Set to nothing is not a key.
        expect(
            compose(image + published + '\nenvironment:\n  LLAMA_API_KEY: ""'),
        ).toHaveLength(1);
    });

    it('still flags vLLM with a key, which covers only part of it', () => {
        expect(
            compose(
                'image: vllm/vllm-openai:v0.11.0' +
                    published +
                    '\ncommand: --api-key x',
            )[0].facts?.[2],
        ).toBe('its access key does not cover every address it answers');
    });

    it('flags servers that ship closed only when their sign-in was turned off', () => {
        const langflow = 'image: langflowai/langflow:latest' + published;
        const litellm =
            'image: ghcr.io/berriai/litellm:main-stable' + published;
        expect(compose(langflow)).toEqual([]);
        expect(compose(litellm)).toEqual([]);
        expect(
            compose(
                langflow + '\nenvironment:\n  LANGFLOW_AUTO_LOGIN: "false"',
            ),
        ).toEqual([]);
        expect(
            compose(langflow + '\nenvironment:\n  LANGFLOW_AUTO_LOGIN: true')[0]
                .facts?.[2],
        ).toBe('its sign-in is turned off here');
        expect(
            compose(
                litellm +
                    '\nenvironment:\n  - LITELLM_DANGEROUSLY_PERMIT_WEAK_OR_UNSET_MASTER_KEY=true',
            ),
        ).toHaveLength(1);
    });

    it('does not take another image for one of them', () => {
        for (const image of [
            'acme/ollama',
            'ollama/ollama-exporter',
            'postgres:17',
        ])
            expect(compose('image: ' + image + published)).toEqual([]);
    });

    it('never carries the value of a key or a port', () => {
        const found = compose(
            'image: vllm/vllm-openai' +
                published +
                '\nenvironment:\n  VLLM_API_KEY: made-up-value',
        );
        expect(found).toHaveLength(1);
        expect(JSON.stringify(found)).not.toContain('made-up-value');
    });

    const workload = (pod = '', labels = 'app: llm') => `apiVersion: apps/v1
kind: Deployment
metadata:
  name: llm
spec:
  template:
    metadata:
      labels: { ${labels} }
    spec:
      ${pod}
      containers:
        - name: llm
          image: ollama/ollama
`;
    const svc = (spec: string, metadata = '') => `---
apiVersion: v1
kind: Service
metadata:
  name: llm
  ${metadata}
spec:
  selector: { app: llm }
  ${spec}
`;
    it('matches a workload with the Service that opens it', () => {
        const k8s = (body: string) =>
            open('k8s/llm.yaml', body).map((r) => [r.severity, r.line, r.name]);
        expect(k8s(workload() + svc('type: LoadBalancer'))).toEqual([
            ['high', 13, 'Deployment/llm'],
        ]);
        expect(k8s(workload() + svc('type: NodePort'))).toEqual([
            ['medium', 13, 'Deployment/llm'],
        ]);
        expect(k8s(workload('hostNetwork: true'))).toHaveLength(1);
        for (const closed of [
            workload(),
            workload() + svc('type: ClusterIP'),
            workload('', 'app: other') + svc('type: LoadBalancer'),
            workload() + svc('type: LoadBalancer', 'namespace: other'),
            workload() +
                svc(
                    'type: LoadBalancer',
                    'annotations: { networking.gke.io/load-balancer-type: Internal }',
                ),
            workload() +
                svc(
                    'type: LoadBalancer',
                    'annotations: { service.beta.kubernetes.io/aws-load-balancer-scheme: internal }',
                ),
            workload() +
                svc(
                    'type: LoadBalancer\n  loadBalancerSourceRanges: [10.0.0.0/8]',
                ),
        ])
            expect(k8s(closed)).toEqual([]);
        expect(
            k8s(
                workload() +
                    svc(
                        'type: LoadBalancer',
                        'annotations: { service.beta.kubernetes.io/aws-load-balancer-scheme: internet-facing }',
                    ),
            ),
        ).toHaveLength(1);
    });

    it('reaches the report in plain words, a development file apart and low', () => {
        const body = service(`image: ollama/ollama\nports:\n  - "11434:11434"`);
        const issues = containerIssues([
            {
                repository: {},
                resources: [],
                containerRisks: [
                    ...open('docker-compose.yml', body),
                    ...open('docker-compose.dev.yml', body),
                ],
            },
        ]);
        expect(issues.map((i) => [i.title, i.severity, i.standards])).toEqual([
            [
                'AI server open to anyone who can reach it',
                'medium',
                ['CWE-306'],
            ],
            [
                'Development and test files: AI server open to anyone who can reach it',
                'low',
                ['CWE-306'],
            ],
        ]);
        expect(issues[0].fix?.text).toContain('127.0.0.1');
    });

    it("flags Ollama's port open to the internet in Terraform, by itself only", () => {
        const rules = (from: number, to: number, cidr = '0.0.0.0/0') => {
            const body = `resource "aws_vpc_security_group_ingress_rule" "llm" {
  cidr_ipv4   = "${cidr}"
  ip_protocol = "tcp"
  from_port   = ${from}
  to_port     = ${to}
}
resource "google_compute_firewall" "llm" {
  source_ranges = ["${cidr}"]
  allow {
    protocol = "tcp"
    ports    = ["${from === to ? from : from + '-' + to}"]
  }
}
resource "azurerm_network_security_rule" "llm" {
  direction              = "Inbound"
  access                 = "Allow"
  source_address_prefix  = "${cidr}"
  destination_port_range = "${from === to ? from : from + '-' + to}"
}`;
            return terraformRisks(
                'main.tf',
                body,
                parseToObject(body)[0],
            ).filter((r) => r.rule === 'tf-ai-port-open').length;
        };
        expect(rules(11434, 11434)).toBe(3);
        expect(rules(11434, 11434, '10.0.0.0/8')).toBe(0);
        expect(rules(8000, 12000)).toBe(0);
    });
});
