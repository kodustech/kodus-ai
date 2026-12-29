import type { AccountReport } from './cloud-account';
import {
    resourceName,
    terraformDeclarations,
    traceToCode,
} from './terraform-map';

const main = [
    '# assets',
    'resource "aws_s3_bucket" "assets" {',
    '  bucket = "acme-assets" # literal',
    '  tags = {',
    '    bucket = "not-this-one"',
    '  }',
    '}',
    '',
    'resource "aws_s3_bucket" "logs" {',
    '  bucket = "${var.prefix}-logs"',
    '}',
    'resource "aws_lambda_function" "api" {',
    '  function_name = "acme-api"',
    '  environment {',
    '    variables = { A = "}" }',
    '  }',
    '}',
    'resource "aws_vpc" "main" {',
    '  name = "ignored-type"',
    '}',
    'variable "bucket" { default = "from-variable" }',
].join('\n');

describe('terraformDeclarations', () => {
    it('keeps literal names of known resources with file and line, never variables or nested blocks', () => {
        expect(terraformDeclarations('infra', 'aws/main.tf', main)).toEqual([
            {
                repository: 'infra',
                file: 'aws/main.tf',
                line: 3,
                address: 'aws_s3_bucket.assets',
                name: 'acme-assets',
            },
            {
                repository: 'infra',
                file: 'aws/main.tf',
                line: 13,
                address: 'aws_lambda_function.api',
                name: 'acme-api',
            },
        ]);
    });
});

describe('resourceName', () => {
    it.each([
        ['acme-assets', 'acme-assets'],
        ['arn:aws:s3:::acme-assets', 'acme-assets'],
        [
            'arn:aws:lambda:us-east-1:111122223333:function:acme-api:3',
            'acme-api',
        ],
        ['arn:aws:iam::111122223333:role/service/acme-deploy', 'acme-deploy'],
    ])('%s → %s', (resource, name) => {
        expect(resourceName(resource)).toBe(name);
    });
});

describe('traceToCode', () => {
    it('traces only unambiguous matches', () => {
        const report: AccountReport = {
            checkedAt: '2026-12-17T00:00:00.000Z',
            modules: { posture: 'read', threats: 'read' },
            findings: [
                {
                    module: 'posture',
                    severity: 'high',
                    title: 'Public bucket',
                    resource: 'acme-assets',
                    source: 'S3',
                },
                {
                    module: 'threats',
                    severity: 'critical',
                    title: 'Lambda policy allows public access',
                    resource:
                        'arn:aws:lambda:us-east-1:111122223333:function:acme-api',
                    source: 'Security Hub',
                },
                {
                    module: 'posture',
                    severity: 'low',
                    title: 'Versioning off',
                    resource: 'twice',
                    source: 'S3',
                },
            ],
        };
        const declarations = [
            ...terraformDeclarations('infra', 'main.tf', main),
            ...['a.tf', 'b.tf'].flatMap((file) =>
                terraformDeclarations(
                    'infra',
                    file,
                    'resource "aws_s3_bucket" "x" {\n  bucket = "twice"\n}',
                ),
            ),
        ];
        traceToCode(report, { declarations, files: 3, partial: true });
        expect(report.findings.map((f) => f.code)).toEqual([
            {
                repository: 'infra',
                file: 'main.tf',
                line: 3,
                address: 'aws_s3_bucket.assets',
            },
            {
                repository: 'infra',
                file: 'main.tf',
                line: 13,
                address: 'aws_lambda_function.api',
            },
            undefined,
        ]);
        expect(report.code).toEqual({ files: 3, mapped: 2, partial: true });
    });
});

it('reads no brace or name inside a comment, a heredoc or a string as code', () => {
    const body = [
        'resource "aws_iam_role" "app" {',
        '  /* closes } here',
        '  name = "commented" */',
        '  description = "see #1 // }"',
        '  path = "/${lookup(var.paths, "}")}/$${x/"',
        '  assume_role_policy = <<-EOF',
        '    }',
        '    name = "in-heredoc"',
        '  EOF',
        '  name = "app" /* the role */',
        '}',
        'resource "constructor" "x" {',
        '  name = "inherited"',
        '}',
    ].join('\n');
    expect(terraformDeclarations('infra', 'a.tf', body)).toEqual([
        {
            repository: 'infra',
            file: 'a.tf',
            line: 10,
            address: 'aws_iam_role.app',
            name: 'app',
        },
    ]);
});
