/**
 * `API_LLM_API_KEY_FILE` (#2933): what the two OpenAI-protocol builds put on the
 * wire when the env model's key lives in a file. The only listener is a local
 * HTTP server that records the Authorization header of every request.
 */
import {
    mkdtempSync,
    renameSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from 'fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'os';
import { join } from 'path';
import { generateText } from 'ai';
import {
    keyFileFetch,
    KEY_FILE_GRACE_MS,
    KEY_FILE_PLACEHOLDER,
    readApiKeyFile,
} from './api-key-file';
import { buildModelFromSlot } from './byok-to-vercel';
import { classifyLLMError, LlmErrorCategory } from './error-classifier';

const KEYS = [
    'API_LLM_PROVIDER_MODEL',
    'API_LLM_PROVIDER',
    'API_LLM_API_KEY',
    'API_LLM_API_KEY_FILE',
    'API_LLM_BASE_URL',
    'API_LLM_REASONING_EFFORT',
    'API_OPEN_AI_API_KEY',
    'API_OPENAI_FORCE_BASE_URL',
] as const;
const saved: Record<string, string | undefined> = {};

let dir: string;
let file: string;
let server: Server;
let baseURL: string;
let sent: Array<string | undefined>;

beforeAll(async () => {
    server = createServer((req, res) => {
        sent.push(req.headers.authorization);
        // Refused, so neither SDK needs a protocol-correct answer.
        res.statusCode = 400;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'refused' } }));
    });
    await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
    );
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
    sent = [];
    dir = mkdtempSync(join(tmpdir(), 'llm-key-file-'));
    file = join(dir, 'token');
    for (const k of KEYS) {
        saved[k] = process.env[k];
        delete process.env[k];
    }
});

afterEach(() => {
    jest.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
    for (const k of KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
    }
});

/** Moves the clock `ms` past the real one (the timers keep running). */
const advance = (ms: number) => {
    const now = Date.now() + ms;
    jest.spyOn(Date, 'now').mockReturnValue(now);
};

const failure = (run: () => unknown): Error => {
    try {
        run();
    } catch (error) {
        return error as Error;
    }
    throw new Error('expected a failure');
};

describe('readApiKeyFile', () => {
    it('trims the trailing newline', () => {
        writeFileSync(file, 'token-one\n');
        expect(readApiKeyFile(file)).toBe('token-one');
    });

    it('picks up the symlink swap the kubelet rotates a projected token with', () => {
        writeFileSync(join(dir, 'v1'), 'token-one');
        writeFileSync(join(dir, 'v2'), 'token-two');
        symlinkSync('v1', file);
        expect(readApiKeyFile(file)).toBe('token-one');
        symlinkSync('v2', join(dir, 'next'));
        renameSync(join(dir, 'next'), file);
        expect(readApiKeyFile(file)).toBe('token-two');
    });

    it('names the variable and the cause when the file is missing, never the path', () => {
        const { message } = failure(() => readApiKeyFile(file));
        expect(message).toBe(
            'API_LLM_API_KEY_FILE points to a file that cannot be read (ENOENT), so it gives no key.',
        );
    });

    it('treats an empty file as unusable', () => {
        writeFileSync(file, ' \n');
        expect(failure(() => readApiKeyFile(file)).message).toBe(
            'API_LLM_API_KEY_FILE points to an empty file, so it gives no key.',
        );
    });

    it('refuses content no header can carry without quoting it', () => {
        writeFileSync(file, 'secret-one\nsecret-two\n');
        const { message } = failure(() => readApiKeyFile(file));
        expect(message).toContain('API_LLM_API_KEY_FILE');
        expect(message).not.toMatch(/secret/);
    });

    describe('a file caught while it is rewritten in place', () => {
        const BROKEN: Array<[string, () => void]> = [
            ['truncated', () => writeFileSync(file, '')],
            ['removed', () => rmSync(file)],
            ['malformed', () => writeFileSync(file, 'half a token')],
        ];

        it.each(BROKEN)(
            '%s: keeps the last token, then takes the new one',
            (_, breakIt) => {
                writeFileSync(file, 'token-one');
                expect(readApiKeyFile(file)).toBe('token-one');
                breakIt();
                expect(readApiKeyFile(file)).toBe('token-one');
                writeFileSync(file, 'token-two-rotated');
                expect(readApiKeyFile(file)).toBe('token-two-rotated');
            },
        );

        it.each(BROKEN)(
            '%s: throws once the grace since the first failure is over',
            (_, breakIt) => {
                writeFileSync(file, 'token-one');
                readApiKeyFile(file);
                breakIt();
                advance(0);
                expect(readApiKeyFile(file)).toBe('token-one');
                advance(KEY_FILE_GRACE_MS - 1);
                expect(readApiKeyFile(file)).toBe('token-one');
                // Counted from the first failure, not from the last one.
                advance(1);
                const { message } = failure(() => readApiKeyFile(file));
                expect(message).toContain('API_LLM_API_KEY_FILE');
                expect(message).not.toContain('token-one');
                expect(message).not.toContain(file);
            },
        );

        it('starts a new grace after the file recovers', () => {
            writeFileSync(file, 'token-one');
            readApiKeyFile(file);
            writeFileSync(file, '');
            advance(0);
            readApiKeyFile(file);
            writeFileSync(file, 'token-two-rotated');
            expect(readApiKeyFile(file)).toBe('token-two-rotated');
            writeFileSync(file, '');
            advance(KEY_FILE_GRACE_MS + 1);
            expect(readApiKeyFile(file)).toBe('token-two-rotated');
        });

        it('never lends the token of another path', () => {
            writeFileSync(file, 'token-one');
            readApiKeyFile(file);
            expect(
                failure(() => readApiKeyFile(join(dir, 'other'))).message,
            ).toContain('ENOENT');
            // Nor does the failed path cost the good one its token.
            expect(readApiKeyFile(file)).toBe('token-one');
        });
    });
});

describe('keyFileFetch', () => {
    it('replaces the Authorization header, keeps the others and calls the inner transport', async () => {
        writeFileSync(file, 'token-one');
        const inner = jest.fn(async () => new Response('{}'));
        await keyFileFetch(file, inner as unknown as typeof fetch)(
            'https://gateway.test/v1',
            {
                method: 'POST',
                headers: { 'Authorization': 'Bearer placeholder', 'x-a': 'b' },
            },
        );
        const [url, init] = inner.mock.calls[0] as unknown as [
            string,
            RequestInit,
        ];
        expect(url).toBe('https://gateway.test/v1');
        expect(init.method).toBe('POST');
        expect(Object.fromEntries(init.headers as Headers)).toEqual({
            'authorization': 'Bearer token-one',
            'x-a': 'b',
        });
    });
});

describe.each([
    ['openai', 'gpt-4.1'],
    ['openai_compatible', 'some-model'],
])('a declared %s env model with a key file', (provider, model) => {
    const call = (built: ReturnType<typeof buildModelFromSlot>) =>
        generateText({
            model: built as any,
            prompt: 'ping',
            maxRetries: 0,
        }).then(
            () => undefined,
            (error: unknown) => error,
        );

    beforeEach(() => {
        Object.assign(process.env, {
            API_LLM_PROVIDER: provider,
            API_LLM_PROVIDER_MODEL: model,
            API_LLM_BASE_URL: baseURL,
            API_LLM_API_KEY_FILE: file,
        });
        writeFileSync(file, 'token-one\n');
    });

    it('sends the current token from ONE built model across a rotation', async () => {
        const built = buildModelFromSlot();
        await call(built);
        writeFileSync(file, 'token-two-rotated\n');
        await call(built);
        expect(sent).toEqual(['Bearer token-one', 'Bearer token-two-rotated']);
    });

    it('goes through the caller transport (the structured-output path passes options too)', async () => {
        const transport = jest.fn(fetch);
        await call(
            buildModelFromSlot(undefined, {
                structuredOutputs: true,
                fetch: transport as unknown as typeof fetch,
            }),
        );
        expect(transport).toHaveBeenCalledTimes(1);
        expect(sent).toEqual(['Bearer token-one']);
    });

    it('keeps the last token for a moment when the file goes away mid-review, then fails as a configuration error, sending nothing', async () => {
        const built = buildModelFromSlot();
        rmSync(file);
        advance(0);
        await call(built);
        expect(sent).toEqual(['Bearer token-one']);
        sent = [];
        advance(KEY_FILE_GRACE_MS);
        const info = classifyLLMError(await call(built));
        expect(sent).toEqual([]);
        expect(info.category).toBe(LlmErrorCategory.CONFIG_INVALID);
        expect(info.friendlyMessage).toBe(
            'API_LLM_API_KEY_FILE points to a file that cannot be read (ENOENT), so it gives no key.',
        );
    });

    it('keeps the token out of the error of a refused call', async () => {
        const error = (await call(buildModelFromSlot())) as Error;
        expect(sent).toHaveLength(1);
        expect(
            JSON.stringify(error, Object.getOwnPropertyNames(error)),
        ).not.toContain('token-one');
    });

    it('sends an explicit API_LLM_API_KEY instead of the file', async () => {
        process.env.API_LLM_API_KEY = 'sk-explicit';
        await call(buildModelFromSlot());
        expect(sent).toEqual(['Bearer sk-explicit']);
    });

    it('sends the file token, not the API_OPEN_AI_API_KEY kept for embeddings', async () => {
        process.env.API_OPEN_AI_API_KEY = 'sk-embeddings';
        await call(buildModelFromSlot());
        expect(sent).toEqual(['Bearer token-one']);
    });

    it('never sends the placeholder', async () => {
        await call(buildModelFromSlot());
        expect(sent.join()).not.toContain(KEY_FILE_PLACEHOLDER);
    });
});
