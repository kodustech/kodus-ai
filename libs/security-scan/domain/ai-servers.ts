/**
 * AI servers a container file runs that answer whoever reaches them. Two ways
 * to be open, both read from each project's own documentation: servers that
 * ship with no sign-in, and servers that ship closed and had it turned off.
 * One that ships closed and was left alone is never listed.
 *
 * Pure: names, flags and switches only. No value of a key is kept.
 */
export type AiServer = { product: string; why: string };

type Run = {
    image: unknown;
    /** entrypoint/command/args, each a string or a list. */
    args: unknown[];
    /** A Compose list or map, or a Kubernetes list. */
    env: unknown;
    /** More variables come from somewhere this file does not show. */
    moreEnv: boolean;
};

const NO_KEY = 'no access key is set in this file';

const OPEN_BY_DEFAULT: {
    product: string;
    image: RegExp;
    /** Absent: the server has no sign-in of its own. */
    key?: { env: RegExp; flag: RegExp };
    /** What stays open with the key set. */
    despiteKey?: string;
}[] = [
    { product: 'Ollama', image: /^ollama\/ollama$/ },
    {
        product: 'vLLM',
        image: /^vllm\/vllm-openai$/,
        key: { env: /^VLLM_API_KEY$/, flag: /(^|\s)--api-key(\s|=|$)/ },
        despiteKey: 'its access key does not cover every address it answers',
    },
    {
        product: 'llama.cpp',
        image: /^ghcr\.io\/gg(ml-org|erganov)\/llama\.cpp$/,
        key: {
            env: /^LLAMA_API_KEY$|^LLAMA_ARG_API_KEY_FILE$/,
            flag: /(^|\s)--api-key(-file)?(\s|=|$)/,
        },
    },
    {
        product: 'LocalAI',
        image: /^((quay\.io\/)?go-skynet\/local-ai|localai\/localai)$/,
        key: {
            env: /^(LOCALAI_)?API_KEY$|^LOCALAI_AUTH$/,
            flag: /(^|\s)--api-keys?(\s|=|$)/,
        },
    },
];

const TURNED_OFF: { product: string; image: RegExp; off: RegExp }[] = [
    {
        product: 'Langflow',
        image: /^langflowai\/langflow$/,
        off: /^LANGFLOW_AUTO_LOGIN$/,
    },
    {
        product: 'LiteLLM',
        image: /^(ghcr\.io\/berriai|litellm|berriai)\/litellm(-\w+)*$/,
        off: /^LITELLM_DANGEROUSLY_PERMIT_WEAK_OR_UNSET_MASTER_KEY$/,
    },
];

/** The image without docker.io, tag or digest. */
const repositoryOf = (image: string) =>
    image
        .toLowerCase()
        .replace(/^docker\.io\//, '')
        .replace(/@.*$/, '')
        .replace(/:[^/:]*$/, '');

/** Variable names, with the value only of plain ones. */
function variables(env: unknown): Map<string, string | undefined> {
    const out = new Map<string, string | undefined>();
    const set = (k: unknown, v: unknown) => {
        if (typeof k === 'string')
            out.set(
                k.trim(),
                v === undefined || v === null ? undefined : String(v),
            );
    };
    if (Array.isArray(env))
        for (const e of env.slice(0, 500)) {
            if (typeof e === 'string') {
                const i = e.indexOf('=');
                if (i < 0) set(e, undefined);
                else set(e.slice(0, i), e.slice(i + 1));
            } else if (e && typeof e === 'object')
                set((e as any).name, (e as any).value);
        }
    else if (env && typeof env === 'object')
        for (const [k, v] of Object.entries(env)) set(k, v);
    return out;
}

export function aiServer(run: Run): AiServer | undefined {
    if (typeof run.image !== 'string' || run.image.length > 300)
        return undefined;
    const image = repositoryOf(run.image);
    const env = variables(run.env);

    const off = TURNED_OFF.find((s) => s.image.test(image));
    if (off) {
        const on = [...env].some(
            ([k, v]) => off.off.test(k) && /^(true|1|yes|on)$/i.test(v ?? ''),
        );
        return on
            ? { product: off.product, why: 'its sign-in is turned off here' }
            : undefined;
    }

    const open = OPEN_BY_DEFAULT.find((s) => s.image.test(image));
    if (!open) return undefined;
    if (!open.key)
        return { product: open.product, why: 'it has no sign-in of its own' };
    const args = run.args.flat().map(String).join(' ').slice(0, 20_000);
    const keyed =
        open.key.flag.test(args) ||
        // Set to nothing is not set; a name alone is passed from outside.
        [...env].some(([k, v]) => open.key!.env.test(k) && v !== '');
    if (keyed)
        return open.despiteKey
            ? { product: open.product, why: open.despiteKey }
            : undefined;
    // The key may be in a file this one only names: not known, not said.
    if (run.moreEnv)
        return open.despiteKey
            ? { product: open.product, why: open.despiteKey }
            : undefined;
    return { product: open.product, why: NO_KEY };
}
