/**
 * How a repository's Terraform sets up its cloud: read from the parsed HCL
 * (hcl2-parser output), never planned or applied. Like container-surface.ts,
 * a risk carries only our wording, a path, a line and a label that passes
 * `named`, never free text from the file.
 */
export type TerraformRule =
    | 'tf-admin-port-open'
    | 'tf-all-ports-open'
    | 'tf-ai-port-open'
    | 'tf-storage-public'
    | 'tf-storage-guard-off'
    | 'tf-database-public'
    | 'tf-database-unencrypted'
    | 'tf-disk-unencrypted'
    | 'tf-admin-policy'
    | 'tf-trail-single-region'
    | 'tf-http-listener';

export type TerraformRisk = {
    rule: TerraformRule;
    severity: 'critical' | 'high' | 'medium' | 'low';
    path: string;
    line?: number;
    /** The resource label, only when it passes `named`. */
    name?: string;
    facts?: string[];
};

const named = (s: unknown): string | undefined =>
    typeof s === 'string' && /^[\w.-]{1,100}$/.test(s) ? s : undefined;
const ANYWHERE = new Set(['0.0.0.0/0', '::/0', '*', 'Internet', 'Any']);
const ADMIN_PORTS = [22, 3389];
/**
 * Ollama's own default port, opened by itself: it has no sign-in. Other AI
 * servers use ports many services share, and a wide range names none.
 */
const AI_PORT = 11434;
const isAiPort = (from: unknown, to: unknown) =>
    num(from) === AI_PORT && (num(to) ?? AI_PORT) === AI_PORT;

const list = (v: unknown): unknown[] =>
    Array.isArray(v) ? v : v === undefined || v === null ? [] : [v];
const strings = (v: unknown) =>
    list(v).filter((x): x is string => typeof x === 'string');
/**
 * Whether a load balancer redirect leaves plain HTTP. Without a protocol, or
 * with "#{protocol}", it keeps the one of the request. One set elsewhere
 * (`var.x`) is not known to be plain HTTP.
 */
const redirectsToHttps = (redirect: unknown) =>
    (list(redirect) as Record<string, unknown>[]).some(
        ({ protocol }) =>
            typeof protocol === 'string' && /^(HTTPS$|\$\{)/i.test(protocol),
    );
const num = (v: unknown) =>
    typeof v === 'number'
        ? v
        : typeof v === 'string' && /^\d+$/.test(v)
          ? Number(v)
          : undefined;
const isTrue = (v: unknown) => v === true || v === 'true';
const isFalse = (v: unknown) => v === false || v === 'false';

/** Ports a from/to range or an Azure port list opens, as admin ports hit. */
function adminPortsIn(from: unknown, to: unknown): number[] {
    const a = num(from);
    const b = num(to) ?? a;
    if (a === undefined || b === undefined) return [];
    // 0-0 with protocol -1 is "all"; handled by the caller.
    return ADMIN_PORTS.filter((p) => p >= a && p <= b);
}

function azurePorts(rule: Record<string, unknown>): number[] {
    const ranges = [
        ...strings(rule.destination_port_range),
        ...strings(rule.destination_port_ranges),
    ];
    if (ranges.includes('*')) return ADMIN_PORTS;
    return ADMIN_PORTS.filter((p) =>
        ranges.some((r) => {
            const [lo, hi] = r.split('-').map(Number);
            return p >= lo && p <= (hi || lo);
        }),
    );
}

/** A policy document where one statement allows every action on every resource. */
function allowsEverything(policy: unknown): boolean {
    if (typeof policy !== 'string') return false;
    // Each block is read on its own: an Allow and a wildcard Deny are two.
    const open = [''];
    for (const char of policy.replace(/\s+/g, '')) {
        if (char === '{') open.push('');
        else if (char === '}' && open.length > 1) {
            const block = open.pop()!;
            if (
                /"?Effect"?[:=]"Allow"/.test(block) &&
                /"?Action"?[:=]\[?"\*"\]?/.test(block) &&
                /"?Resource"?[:=]\[?"\*"\]?/.test(block)
            )
                return true;
        } else open[open.length - 1] += char;
    }
    return false;
}

export function terraformRisks(
    path: string,
    body: string,
    doc: { resource?: Record<string, Record<string, unknown[]>> } & Record<
        string,
        unknown
    >,
): TerraformRisk[] {
    const risks: TerraformRisk[] = [];
    // Where each block opens, read once: a file can carry thousands of risks.
    let opens: Map<string, number> | undefined;
    const lineOf = (kind: string, label: string, block = 'resource') => {
        if (!opens) {
            opens = new Map();
            for (const [i, text] of body.split('\n').entries()) {
                const m = /^[ \t]*(\w+)[ \t]+"([^"]+)"[ \t]+"([^"]+)"/.exec(
                    text,
                );
                const key = m && m.slice(1).join('\0');
                if (key && !opens.has(key)) opens.set(key, i + 1);
            }
        }
        return opens.get([block, kind, label].join('\0'));
    };
    const add = (
        rule: TerraformRule,
        severity: TerraformRisk['severity'],
        kind: string,
        label: string,
        facts?: string[],
        block?: string,
    ) =>
        risks.push({
            rule,
            severity,
            path,
            line: lineOf(kind, label, block),
            ...(named(label) ? { name: kind + '.' + label } : {}),
            ...(facts?.length ? { facts } : {}),
        });

    const each = (
        blocks: Record<string, Record<string, unknown[]>> | undefined,
        visit: (kind: string, label: string, v: Record<string, any>) => void,
    ) => {
        for (const [kind, byLabel] of Object.entries(blocks ?? {}))
            for (const [label, values] of Object.entries(byLabel ?? {}))
                for (const v of list(values))
                    if (v && typeof v === 'object')
                        visit(kind, label, v as Record<string, any>);
    };

    each(doc.resource, (kind, label, v) => {
        // Network: who can reach an admin port, or every port.
        const ingress = (
            rule: Record<string, any>,
            cidrs: string[],
            protocol: unknown,
            from: unknown,
            to: unknown,
        ) => {
            const open = cidrs.filter((c) => ANYWHERE.has(c));
            if (!open.length) return;
            if (String(protocol) === '-1' || protocol === 'all') {
                add('tf-all-ports-open', 'high', kind, label, [
                    'every port, from ' + open.join(' and '),
                ]);
                return;
            }
            const ports = adminPortsIn(from, to);
            if (ports.length)
                add('tf-admin-port-open', 'high', kind, label, [
                    'port ' +
                        ports.join(' and ') +
                        ' from ' +
                        open.join(' and '),
                ]);
            if (isAiPort(from, to))
                add('tf-ai-port-open', 'high', kind, label, [
                    'port ' + AI_PORT + ' from ' + open.join(' and '),
                ]);
            void rule;
        };
        if (kind === 'aws_security_group')
            for (const r of list(v.ingress) as Record<string, any>[])
                ingress(
                    r,
                    [...strings(r.cidr_blocks), ...strings(r.ipv6_cidr_blocks)],
                    r.protocol,
                    r.from_port,
                    r.to_port,
                );
        if (kind === 'aws_security_group_rule' && v.type === 'ingress')
            ingress(
                v,
                [...strings(v.cidr_blocks), ...strings(v.ipv6_cidr_blocks)],
                v.protocol,
                v.from_port,
                v.to_port,
            );
        if (kind === 'aws_vpc_security_group_ingress_rule')
            ingress(
                v,
                [...strings(v.cidr_ipv4), ...strings(v.cidr_ipv6)],
                v.ip_protocol,
                v.from_port,
                v.to_port,
            );
        if (
            kind === 'google_compute_firewall' &&
            (v.direction ?? 'INGRESS') === 'INGRESS'
        ) {
            // Google reads a rule that names no source at all as from anywhere
            // (the provider refuses one since version 4).
            const anySource = [
                v.source_ranges,
                v.source_tags,
                v.source_service_accounts,
            ].every((source) => !list(source).length);
            const open = anySource
                ? ['0.0.0.0/0']
                : strings(v.source_ranges).filter((c) => ANYWHERE.has(c));
            const admin = new Set<string | number>();
            for (const allow of list(v.allow) as Record<string, any>[]) {
                if (!open.length) break;
                if (strings(allow.ports).includes(String(AI_PORT)))
                    add('tf-ai-port-open', 'high', kind, label, [
                        'port ' + AI_PORT + ' from ' + open.join(' and '),
                    ]);
                if (allow.protocol === 'all') {
                    add('tf-all-ports-open', 'high', kind, label, [
                        'every port, from ' + open.join(' and '),
                    ]);
                    break;
                }
                const ports = strings(allow.ports).flatMap((p) => {
                    const [lo, hi] = p.split('-');
                    return adminPortsIn(lo, hi);
                });
                if (!strings(allow.ports).length && allow.protocol === 'tcp')
                    ports.push(...ADMIN_PORTS);
                for (const port of ports) admin.add(port);
            }
            if (admin.size)
                add('tf-admin-port-open', 'high', kind, label, [
                    'port ' +
                        [...admin].join(' and ') +
                        ' from ' +
                        open.join(' and '),
                ]);
        }
        const azureRules =
            kind === 'azurerm_network_security_rule'
                ? [v]
                : kind === 'azurerm_network_security_group'
                  ? (list(v.security_rule) as Record<string, any>[])
                  : [];
        for (const r of azureRules) {
            if (r.direction !== 'Inbound' || r.access !== 'Allow') continue;
            const sources = [
                ...strings(r.source_address_prefix),
                ...strings(r.source_address_prefixes),
            ].filter((c) => ANYWHERE.has(c));
            const ports = azurePorts(r);
            if (
                sources.length &&
                [
                    ...strings(r.destination_port_range),
                    ...strings(r.destination_port_ranges),
                ].includes(String(AI_PORT))
            )
                add('tf-ai-port-open', 'high', kind, label, [
                    'port ' + AI_PORT + ' from ' + sources.join(' and '),
                ]);
            if (sources.length && ports.length)
                add('tf-admin-port-open', 'high', kind, label, [
                    'port ' +
                        ports.join(' and ') +
                        ' from ' +
                        sources.join(' and '),
                ]);
        }

        // Storage readable by anyone.
        if (
            (kind === 'aws_s3_bucket' || kind === 'aws_s3_bucket_acl') &&
            ['public-read', 'public-read-write'].includes(v.acl)
        )
            add('tf-storage-public', 'high', kind, label, ['acl ' + v.acl]);
        if (kind === 'aws_s3_bucket_public_access_block') {
            const off = [
                'block_public_acls',
                'block_public_policy',
                'ignore_public_acls',
                'restrict_public_buckets',
            ].filter((k) => isFalse(v[k]));
            if (off.length)
                add('tf-storage-guard-off', 'medium', kind, label, [
                    off.join(', ') + ' turned off',
                ]);
        }
        if (
            /^google_storage_bucket_iam_(member|binding)$/.test(kind) &&
            [...strings(v.member), ...strings(v.members)].some((m) =>
                ['allUsers', 'allAuthenticatedUsers'].includes(m),
            )
        )
            add('tf-storage-public', 'high', kind, label, [
                'granted to allUsers or allAuthenticatedUsers',
            ]);
        if (
            kind === 'azurerm_storage_account' &&
            (isTrue(v.allow_nested_items_to_be_public) ||
                isTrue(v.allow_blob_public_access))
        )
            // It lets a container be public; it does not make one so.
            add('tf-storage-guard-off', 'medium', kind, label, [
                'public blob access allowed',
            ]);
        if (
            kind === 'azurerm_storage_container' &&
            ['blob', 'container'].includes(v.container_access_type)
        )
            add('tf-storage-public', 'high', kind, label, [
                'container access ' + v.container_access_type,
            ]);

        // Databases.
        if (kind === 'aws_db_instance' || kind === 'aws_rds_cluster') {
            if (isTrue(v.publicly_accessible))
                add('tf-database-public', 'high', kind, label, [
                    'publicly_accessible = true',
                ]);
            if (!isTrue(v.storage_encrypted))
                add('tf-database-unencrypted', 'medium', kind, label, [
                    v.storage_encrypted === undefined
                        ? 'storage_encrypted not set'
                        : 'storage_encrypted = false',
                ]);
        }
        if (kind === 'google_sql_database_instance')
            for (const s of list(v.settings) as Record<string, any>[])
                for (const ip of list(s.ip_configuration) as Record<
                    string,
                    any
                >[])
                    for (const n of list(ip.authorized_networks) as Record<
                        string,
                        any
                    >[])
                        if (ANYWHERE.has(n.value))
                            add('tf-database-public', 'high', kind, label, [
                                'authorized network ' + n.value,
                            ]);

        // Disks.
        if (kind === 'aws_ebs_volume' && !isTrue(v.encrypted))
            add('tf-disk-unencrypted', 'medium', kind, label, [
                'encrypted not set to true',
            ]);
        if (kind === 'aws_ebs_encryption_by_default' && isFalse(v.enabled))
            add('tf-disk-unencrypted', 'medium', kind, label, [
                'default encryption turned off',
            ]);

        // Identity.
        if (
            /^aws_iam_(policy|role_policy|user_policy|group_policy)$/.test(
                kind,
            ) &&
            allowsEverything(v.policy)
        )
            add('tf-admin-policy', 'high', kind, label, [
                'Action "*" on Resource "*"',
            ]);
        if (
            /^google_project_iam_(member|binding)$/.test(kind) &&
            ['roles/owner', 'roles/editor'].includes(v.role) &&
            [...strings(v.member), ...strings(v.members)].some((m) =>
                m.startsWith('serviceAccount:'),
            )
        )
            add('tf-admin-policy', 'high', kind, label, [
                v.role + ' given to a service account',
            ]);

        // Audit trail and transport.
        if (kind === 'aws_cloudtrail' && !isTrue(v.is_multi_region_trail))
            add('tf-trail-single-region', 'medium', kind, label, [
                'is_multi_region_trail not true',
            ]);
        if (
            kind === 'aws_lb_listener' &&
            v.protocol === 'HTTP' &&
            !(list(v.default_action) as Record<string, any>[]).some(
                (a) => a.type === 'redirect' && redirectsToHttps(a.redirect),
            )
        )
            add('tf-http-listener', 'medium', kind, label, [
                'plain HTTP without a redirect to HTTPS',
            ]);
    });

    each(
        doc.data as Record<string, Record<string, unknown[]>> | undefined,
        (kind, label, v) => {
            if (kind !== 'aws_iam_policy_document') return;
            for (const s of list(v.statement) as Record<string, any>[])
                if (
                    (s.effect ?? 'Allow') === 'Allow' &&
                    strings(s.actions).includes('*') &&
                    strings(s.resources).includes('*')
                ) {
                    add(
                        'tf-admin-policy',
                        'high',
                        kind,
                        label,
                        ['Action "*" on Resource "*"'],
                        'data',
                    );
                    break;
                }
        },
    );
    // The parser groups by resource type; report in file order.
    return risks.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}
