import { pipeline, Readable, Writable } from 'node:stream';

import { cappedStream } from '../application/use-cases/source-tarball.use-case';

function run(chunks: Buffer[], max: number): Promise<{ bytes: number; error?: Error }> {
    let bytes = 0;
    return new Promise((resolve) => {
        pipeline(
            Readable.from(chunks),
            cappedStream(max),
            new Writable({ write(chunk: Buffer, _e, done) { bytes += chunk.length; done(); } }),
            (error) => resolve({ bytes, error: error ?? undefined }),
        );
    });
}

describe('cappedStream (source tarball cap)', () => {
    it('passes a stream at the cap whole', async () => {
        expect(await run([Buffer.alloc(4), Buffer.alloc(4)], 8)).toEqual({ bytes: 8, error: undefined });
    });

    it('errors past the cap instead of serving a cut archive as complete', async () => {
        const out = await run([Buffer.alloc(4), Buffer.alloc(4), Buffer.alloc(1)], 8);
        expect(out.error?.message).toBe('the source tarball is larger than 8 bytes');
        expect(out.bytes).toBeLessThanOrEqual(8);
    });
});
