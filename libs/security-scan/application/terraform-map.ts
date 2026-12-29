import type { AccountReport } from './cloud-account';
/**
 * Where an account resource is declared in Terraform, by its literal name.
 * Reads only the `resource` blocks of `.tf` files, never variables, state or
 * plans: a name built from variables or locals is not mapped. Keeps the
 * file and line, never the file's text.
 */
export type Declaration = {
    repository: string;
    file: string;
    line: number;
    /** The Terraform address, e.g. aws_s3_bucket.assets. */
    address: string;
    name: string;
};

/** The attribute that holds the cloud name of each resource type. */
const NAME_OF: Record<string, string> = {
    aws_s3_bucket: 'bucket',
    aws_lambda_function: 'function_name',
    aws_iam_role: 'name',
    aws_iam_user: 'name',
    aws_iam_policy: 'name',
    aws_ecr_repository: 'name',
    aws_ecs_cluster: 'name',
    aws_ecs_service: 'name',
    aws_lb: 'name',
    aws_sqs_queue: 'name',
    aws_sns_topic: 'name',
    aws_dynamodb_table: 'name',
    aws_db_instance: 'identifier',
    aws_rds_cluster: 'cluster_identifier',
    aws_eks_cluster: 'name',
};
const MAX_LINES = 20000;

/**
 * The lines with comments and heredoc bodies blanked, so a brace or a name
 * inside them is never read as code. Line numbers stay as they are.
 */
function codeLines(lines: string[]): string[] {
    let heredoc: string | undefined;
    let comment = false;
    return lines.map((line) => {
        if (heredoc !== undefined) {
            if (line.trim() === heredoc) heredoc = undefined;
            return '';
        }
        let code = '';
        /** What is open: a string, or an expression inside one. */
        const open: ('"' | '{')[] = [];
        for (let i = 0; i < line.length; i++) {
            const two = line.slice(i, i + 2);
            if (comment) {
                if (two !== '*/') continue;
                comment = false;
                i++;
            } else if (open.length) {
                // Only the outer string's own text is kept.
                const outer = open.length === 1;
                if (open.at(-1) === '{') {
                    if (line[i] === '}') open.pop();
                    else if (line[i] === '"' || line[i] === '{')
                        open.push(line[i] as '"' | '{');
                    continue;
                }
                if (outer) code += line[i];
                if (line[i] === '\\') {
                    i++;
                    if (outer) code += line[i] ?? '';
                } else if (line[i] === '"') open.pop();
                // `$${` is the text `${`, not an expression.
                else if (/^(?:\$\$|%%)\{/.test(line.slice(i, i + 3))) i += 2;
                else if (two === '${' || two === '%{') {
                    open.push('{');
                    i++;
                }
            } else if (two === '/*') {
                comment = true;
                i++;
            } else if (line[i] === '#' || two === '//') {
                break;
            } else {
                if (two === '<<')
                    heredoc = /^<<-?([\w-]+)\s*$/.exec(line.slice(i))?.[1];
                if (heredoc !== undefined) break;
                if (line[i] === '"') open.push('"');
                code += line[i];
            }
        }
        return code;
    });
}

export function terraformDeclarations(
    repository: string,
    file: string,
    body: string,
): Declaration[] {
    const found: Declaration[] = [];
    const lines = codeLines(body.split('\n', MAX_LINES));
    let block: { type: string; label: string; line: number } | undefined;
    let depth = 0;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!block) {
            const start =
                /^\s*resource\s+"([\w-]+)"\s+"([\w-]+)"\s*\{\s*$/.exec(line);
            if (start && Object.hasOwn(NAME_OF, start[1])) {
                block = {
                    type: start[1],
                    label: start[2],
                    line: i + 1,
                };
                depth = 1;
            }
            continue;
        }
        if (depth === 1) {
            const wanted = NAME_OF[block.type];
            const value = new RegExp(
                '^\\s*' + wanted + '\\s*=\\s*"([^"$%{}]{1,255})"\\s*$',
            ).exec(line);
            if (value)
                found.push({
                    repository,
                    file,
                    line: i + 1,
                    address: block.type + '.' + block.label,
                    name: value[1],
                });
        }
        for (const char of line.replace(/"(?:[^"\\]|\\.)*"/g, '""')) {
            if (char === '{') depth++;
            else if (char === '}') depth--;
        }
        if (depth <= 0) block = undefined;
    }
    return found;
}

/**
 * The cloud name in a finding's resource: a bucket name as is, or the last
 * part of an ARN (arn:aws:s3:::name, …:function:name[:qualifier],
 * …:role/path/name).
 */
export function resourceName(resource: string) {
    if (!resource.startsWith('arn:')) return resource;
    const fn = /:function:([^:]+)/.exec(resource);
    if (fn) return fn[1];
    const rest = resource.split(':').slice(5).join(':');
    return rest.split('/').pop() || rest;
}

/** The single declaration of the name, or none when absent or ambiguous. */
export function declarationOf(
    declarations: Map<string, Declaration[]>,
    resource: string,
) {
    const matches = declarations.get(resourceName(resource));
    return matches?.length === 1 ? matches[0] : undefined;
}

/**
 * Adds to each posture and threat finding the one declaration of its
 * resource, and to the report what was read.
 */
export function traceToCode(
    report: AccountReport,
    read: { declarations: Declaration[]; files: number; partial: boolean },
) {
    const byName = new Map<string, Declaration[]>();
    for (const d of read.declarations)
        byName.set(d.name, [...(byName.get(d.name) ?? []), d]);
    let mapped = 0;
    for (const finding of report.findings) {
        const found = declarationOf(byName, finding.resource);
        if (!found) continue;
        finding.code = {
            repository: found.repository,
            file: found.file,
            line: found.line,
            address: found.address,
        };
        mapped++;
    }
    report.code = { files: read.files, mapped, partial: read.partial };
}
