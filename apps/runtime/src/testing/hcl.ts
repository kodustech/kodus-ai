/**
 * A reader for the HCL subset docker/openbao uses (policies and the self-initialization file), for the static tests that
 * check what each identity is granted. Blocks (`path "x" { ... }`, `initialize "a" { request "b" { ... } }`), attributes
 * (`key = value`), strings, numbers, booleans, lists and objects, `#` and `//` comments. Test code only: anything outside
 * that subset throws, so a file the reader does not understand fails the test instead of passing it.
 */
export type HclValue = string | number | boolean | HclValue[] | { [key: string]: HclValue };
export interface HclBlock {
    type: string;
    labels: string[];
    body: HclBody;
}
export interface HclBody {
    attributes: Record<string, HclValue>;
    blocks: HclBlock[];
}

type Token = { kind: 'ident' | 'string' | 'number' | 'punct'; value: string };

function tokenize(text: string): Token[] {
    const out: Token[] = [];
    let i = 0;
    while (i < text.length) {
        const c = text[i];
        if (c === '#' || (c === '/' && text[i + 1] === '/')) {
            while (i < text.length && text[i] !== '\n') i++;
        } else if (/\s/.test(c)) {
            i++;
        } else if (c === '"') {
            let s = '';
            i++;
            while (text[i] !== '"') {
                if (i >= text.length) throw new Error('hcl: unterminated string');
                if (text[i] === '\\') {
                    const n = text[i + 1];
                    s += n === 'n' ? '\n' : n === 't' ? '\t' : n;
                    i += 2;
                } else s += text[i++];
            }
            i++;
            out.push({ kind: 'string', value: s });
        } else if (/[A-Za-z_]/.test(c)) {
            let s = '';
            while (i < text.length && /[A-Za-z0-9_-]/.test(text[i])) s += text[i++];
            out.push({ kind: 'ident', value: s });
        } else if (/[0-9]/.test(c)) {
            let s = '';
            while (i < text.length && /[0-9.]/.test(text[i])) s += text[i++];
            out.push({ kind: 'number', value: s });
        } else if ('{}[]=,:'.includes(c)) {
            out.push({ kind: 'punct', value: c });
            i++;
        } else {
            throw new Error(`hcl: unexpected character ${JSON.stringify(c)}`);
        }
    }
    return out;
}

export function parseHcl(text: string): HclBody {
    const tokens = tokenize(text);
    let p = 0;
    const peek = () => tokens[p];
    const next = () => {
        const t = tokens[p++];
        if (!t) throw new Error('hcl: unexpected end');
        return t;
    };
    const expect = (v: string) => {
        const t = next();
        if (t.kind !== 'punct' || t.value !== v) throw new Error(`hcl: expected ${v}, got ${t.value}`);
    };

    function value(): HclValue {
        const t = next();
        if (t.kind === 'string') return t.value;
        if (t.kind === 'number') return Number(t.value);
        if (t.kind === 'ident' && (t.value === 'true' || t.value === 'false')) return t.value === 'true';
        if (t.kind === 'punct' && t.value === '[') {
            const list: HclValue[] = [];
            while (!(peek()?.kind === 'punct' && peek().value === ']')) {
                list.push(value());
                if (peek()?.kind === 'punct' && peek().value === ',') next();
            }
            next();
            return list;
        }
        if (t.kind === 'punct' && t.value === '{') {
            const obj: Record<string, HclValue> = {};
            while (!(peek()?.kind === 'punct' && peek().value === '}')) {
                const k = next();
                if (k.kind !== 'ident' && k.kind !== 'string') throw new Error(`hcl: bad object key ${k.value}`);
                const sep = next();
                if (sep.kind !== 'punct' || (sep.value !== '=' && sep.value !== ':')) throw new Error('hcl: expected = in object');
                obj[k.value] = value();
                if (peek()?.kind === 'punct' && peek().value === ',') next();
            }
            next();
            return obj;
        }
        throw new Error(`hcl: unexpected value ${t.value}`);
    }

    function body(closing: boolean): HclBody {
        const out: HclBody = { attributes: {}, blocks: [] };
        while (p < tokens.length) {
            if (closing && peek().kind === 'punct' && peek().value === '}') {
                next();
                return out;
            }
            const name = next();
            if (name.kind !== 'ident') throw new Error(`hcl: expected a name, got ${name.value}`);
            if (peek()?.kind === 'punct' && peek().value === '=') {
                next();
                if (name.value in out.attributes) throw new Error(`hcl: ${name.value} set twice`);
                out.attributes[name.value] = value();
                continue;
            }
            const labels: string[] = [];
            while (peek()?.kind === 'string') labels.push(next().value);
            expect('{');
            out.blocks.push({ type: name.value, labels, body: body(true) });
        }
        if (closing) throw new Error('hcl: unclosed block');
        return out;
    }

    return body(false);
}

/** One `path` stanza of an ACL policy. */
export interface PolicyPath {
    path: string;
    capabilities: string[];
    allowedParameters?: Record<string, HclValue>;
    deniedParameters?: Record<string, HclValue>;
}

/** The `path` stanzas of an ACL policy; anything else in the file throws. */
export function policyPaths(text: string): PolicyPath[] {
    const doc = parseHcl(text);
    if (Object.keys(doc.attributes).length) throw new Error('policy: top-level attributes');
    return doc.blocks.map((b) => {
        if (b.type !== 'path' || b.labels.length !== 1) throw new Error(`policy: unexpected block ${b.type}`);
        if (b.body.blocks.length) throw new Error('policy: nested block');
        const { capabilities, allowed_parameters, denied_parameters, ...rest } = b.body.attributes;
        if (Object.keys(rest).length) throw new Error(`policy: unexpected attributes ${Object.keys(rest).join(',')}`);
        if (!Array.isArray(capabilities) || capabilities.some((c) => typeof c !== 'string')) throw new Error('policy: capabilities');
        return {
            path: b.labels[0],
            capabilities: capabilities as string[],
            ...(allowed_parameters !== undefined ? { allowedParameters: allowed_parameters as Record<string, HclValue> } : {}),
            ...(denied_parameters !== undefined ? { deniedParameters: denied_parameters as Record<string, HclValue> } : {}),
        };
    });
}
