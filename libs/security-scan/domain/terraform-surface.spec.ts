import { parseToObject } from 'hcl2-parser';
import { terraformRisks } from './terraform-surface';
import { STANDARDS, terraformIssues } from './repository-checks';

const risks = (body: string) => {
    const [doc] = parseToObject(body);
    return terraformRisks('infra/main.tf', body, doc);
};
const rules = (body: string) => risks(body).map((r) => r.rule);

it('finds the line of every block of a large file without rereading it', () => {
    const one = (n: number) =>
        `resource "aws_security_group" "g${n}" {\n  ingress {\n    from_port = 22\n    to_port = 22\n    protocol = "tcp"\n    cidr_blocks = ["0.0.0.0/0"]\n  }\n}\n`;
    const body = Array.from({ length: 300 }, (_, n) => one(n)).join('');
    const exec = jest.spyOn(RegExp.prototype, 'exec');
    const scanned = () =>
        exec.mock.calls.filter(([text]) => text === body).length;
    const found = risks(body);
    const reread = scanned();
    exec.mockRestore();
    expect(found.map((r) => r.line)).toEqual(
        Array.from({ length: 300 }, (_, n) => n * 8 + 1),
    );
    expect(reread).toBe(0);
});

it('flags SSH or RDP open to anyone on AWS, Google Cloud and Azure, with the line', () => {
    const found = risks(`
resource "aws_security_group" "web" {
  ingress {
    from_port   = 0
    to_port     = 3389
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
resource "google_compute_firewall" "ssh" {
  source_ranges = ["0.0.0.0/0"]
  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}
resource "azurerm_network_security_rule" "rdp" {
  direction                  = "Inbound"
  access                     = "Allow"
  source_address_prefix      = "*"
  destination_port_range     = "3389"
}`);
    expect(found.map((r) => [r.rule, r.line, r.name])).toEqual([
        ['tf-admin-port-open', 2, 'aws_security_group.web'],
        ['tf-admin-port-open', 10, 'google_compute_firewall.ssh'],
        ['tf-admin-port-open', 17, 'azurerm_network_security_rule.rdp'],
    ]);
    expect(found[0].facts).toEqual(['port 22 and 3389 from 0.0.0.0/0']);
});

it('leaves admin ports open only to a private range, and a web port, alone', () => {
    expect(
        rules(`
resource "aws_security_group" "web" {
  ingress {
    from_port   = 22
    to_port     = 22
    protocol    = "tcp"
    cidr_blocks = ["10.0.0.0/8"]
  }
  ingress {
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}`),
    ).toEqual([]);
});

it('reads every allow block of a Google firewall', () => {
    const found = risks(`
resource "google_compute_firewall" "f" {
  source_ranges = ["0.0.0.0/0"]
  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
  allow {
    protocol = "tcp"
    ports    = ["11434", "3389"]
  }
}`);
    expect(found.map((r) => [r.rule, r.facts])).toEqual([
        ['tf-ai-port-open', ['port 11434 from 0.0.0.0/0']],
        ['tf-admin-port-open', ['port 22 and 3389 from 0.0.0.0/0']],
    ]);
});

it('reads a Google firewall that names no source as open to anywhere', () => {
    const firewall = (source: string) =>
        risks(`
resource "google_compute_firewall" "f" {
  ${source}
  allow {
    protocol = "tcp"
    ports    = ["22"]
  }
}`).map((r) => [r.rule, r.facts]);
    expect(firewall('')).toEqual([
        ['tf-admin-port-open', ['port 22 from 0.0.0.0/0']],
    ]);
    expect(firewall('source_tags = ["bastion"]')).toEqual([]);
    expect(firewall('source_service_accounts = ["a@b"]')).toEqual([]);
    expect(firewall('source_ranges = var.ranges')).toEqual([]);
    expect(firewall('direction = "EGRESS"')).toEqual([]);
});

it('flags public storage, public and unencrypted databases, and wide-open policies', () => {
    expect(
        rules(`
resource "aws_s3_bucket_public_access_block" "b" {
  block_public_acls = false
}
resource "google_storage_bucket_iam_member" "m" {
  member = "allUsers"
  role   = "roles/storage.objectViewer"
}
resource "aws_db_instance" "db" {
  publicly_accessible = true
}
resource "aws_iam_policy" "p" {
  policy = jsonencode({ Statement = [{ Effect = "Allow", Action = "*", Resource = "*" }] })
}
data "aws_iam_policy_document" "d" {
  statement {
    actions   = ["*"]
    resources = ["*"]
  }
}
resource "aws_cloudtrail" "t" {
  name = "main"
}`),
    ).toEqual([
        // Turned off, it lets a bucket be public; it does not make it so.
        'tf-storage-guard-off',
        'tf-storage-public',
        'tf-database-public',
        'tf-database-unencrypted',
        'tf-admin-policy',
        'tf-admin-policy',
        'tf-trail-single-region',
    ]);
});

it('keeps a scoped policy and an encrypted private database out', () => {
    expect(
        rules(`
resource "aws_db_instance" "db" {
  publicly_accessible = false
  storage_encrypted   = true
}
resource "aws_iam_policy" "p" {
  policy = jsonencode({ Statement = [{ Effect = "Allow", Action = "s3:GetObject", Resource = "*" }] })
}`),
    ).toEqual([]);
});

it('reads each policy statement on its own, and a storage account setting as what it allows', () => {
    const policy = (statements: string) =>
        rules(`
resource "aws_iam_policy" "p" {
  policy = jsonencode({ Statement = [${statements}] })
}`);
    const read =
        '{ Effect = "Allow", Action = "s3:GetObject", Resource = "arn:aws:s3:::a/*" }';
    // A wildcard Deny beside a narrow Allow restricts: it is no admin policy.
    expect(
        policy(
            read +
                ', { Effect = "Deny", Action = "*", Resource = "*", Condition = { Bool = { "aws:SecureTransport" = "false" } } }',
        ),
    ).toEqual([]);
    expect(
        policy(
            read +
                ', { Effect = "Allow", Condition = { Bool = { "a" = "b" } }, Action = ["*"], Resource = "*" }',
        ),
    ).toEqual(['tf-admin-policy']);
    expect(
        rules(`
resource "azurerm_storage_account" "s" {
  allow_nested_items_to_be_public = true
}`),
    ).toEqual(['tf-storage-guard-off']);
});

it('reports each rule once with every place, and maps only to allowed CWEs and CIS numbers', () => {
    const issues = terraformIssues([
        {
            repository: { fullName: 'acme/infra' },
            resources: [],
            terraformRisks: risks(`
resource "aws_db_instance" "a" {
  publicly_accessible = true
  storage_encrypted   = true
}
resource "aws_db_instance" "b" {
  publicly_accessible = true
  storage_encrypted   = true
}`),
        },
    ]);
    expect(issues.map((i) => [i.title, i.resources.length])).toEqual([
        ['Database reachable from the internet', 2],
    ]);
    expect(issues[0].standards).toEqual(['CWE-732', 'CIS AWS 2.3.3']);
    const cwes = Object.entries(STANDARDS)
        .filter(([rule]) => rule.startsWith('tf-'))
        .flatMap(([, ids]) => ids.filter((id) => id.startsWith('CWE-')));
    // Pillars and categories MITRE discourages or prohibits for mapping.
    for (const banned of ['CWE-16', 'CWE-284', 'CWE-285', 'CWE-311', 'CWE-200'])
        expect(cwes).not.toContain(banned);
});

it('clears a plain HTTP listener only when its redirect goes to HTTPS', () => {
    const listener = (action: string) =>
        rules(`
resource "aws_lb_listener" "web" {
  protocol = "HTTP"
  default_action {
    ${action}
  }
}`);
    const redirect = (protocol: string) =>
        listener(`type = "redirect"
    redirect {
      port        = "443"
      ${protocol}
      status_code = "HTTP_301"
    }`);
    expect(redirect('protocol = "HTTPS"')).toEqual([]);
    // Set elsewhere: not known to be plain HTTP.
    expect(redirect('protocol = var.protocol')).toEqual([]);
    expect(redirect('protocol = "HTTP"')).toEqual(['tf-http-listener']);
    // Left out, or "#{protocol}", keeps the protocol of the request.
    expect(redirect('')).toEqual(['tf-http-listener']);
    expect(redirect('protocol = "#{protocol}"')).toEqual(['tf-http-listener']);
    expect(listener('type = "forward"')).toEqual(['tf-http-listener']);
});
