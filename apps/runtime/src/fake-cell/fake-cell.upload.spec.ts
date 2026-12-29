import { createServer } from 'http';
import type { AddressInfo } from 'net';

import { PROTOCOL_VERSION } from '@libs/runtime/protocol';

import { allowedUploadOrigin, FakeCell } from './fake-cell';
import { SCENARIOS } from './scenarios';

describe('FakeCell upload grants', () => {
    it('reads only from loopback or an origin it was given', () => {
        expect(allowedUploadOrigin('http://127.0.0.1:9/x?s=1')).toBe('http://127.0.0.1:9');
        expect(allowedUploadOrigin('http://localhost:9/x')).toBe('http://localhost:9');
        expect(allowedUploadOrigin('http://169.254.169.254/latest/meta-data')).toBeNull();
        expect(allowedUploadOrigin('http://evil.example/x')).toBeNull();
        expect(allowedUploadOrigin('file:///etc/passwd')).toBeNull();
        expect(allowedUploadOrigin('http://user:pw@127.0.0.1:9/x')).toBeNull();
        expect(allowedUploadOrigin('not a url')).toBeNull();
        expect(allowedUploadOrigin('http://hub:3000/x', ['http://hub:3000'])).toBe('http://hub:3000');
        expect(allowedUploadOrigin('http://hub:3001/x', ['http://hub:3000'])).toBeNull();
    });

    async function runUpload(url: string, extra: Partial<ConstructorParameters<typeof FakeCell>[0]> = {}) {
        const sent: any[] = [];
        const cell = new FakeCell({ cellId: 'c', owner: 'kodus', scenarios: SCENARIOS, send: (f) => sent.push(JSON.parse(f)), ...extra });
        // Register a claim directly: upload requires a known hub claimId.
        (cell as any).claims.set('claim-1', 'fake-1');
        await cell.onFrame(
            JSON.stringify({
                v: PROTOCOL_VERSION,
                id: '11111111-1111-4111-8111-111111111111',
                cellId: 'c',
                claimId: 'claim-1',
                type: 'upload',
                body: { stepId: '22222222-2222-4222-8222-222222222222', files: [{ path: 'a/b.txt', contentRef: 'ref', url }] },
            }),
        );
        return { cell, result: sent.find((m) => m.type === 'step.result') };
    }

    it('refuses a grant on a foreign origin without fetching it', async () => {
        const fetchSpy = jest.spyOn(globalThis, 'fetch');
        const { result } = await runUpload('http://metadata/latest/meta-data?s=1');
        expect(result.body.exec.exitCode).toBe(1);
        expect(result.body.exec.stderr).toContain('not on an origin');
        expect(fetchSpy).not.toHaveBeenCalled();
        fetchSpy.mockRestore();
    });

    it('reads a loopback grant', async () => {
        const server = createServer((_req, res) => res.end('hello'));
        await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
        try {
            const { cell, result } = await runUpload(`http://127.0.0.1:${(server.address() as AddressInfo).port}/g?sig=1`);
            expect(result.body.exec.exitCode).toBe(0);
            expect(cell.uploaded.get('claim-1')?.get('a/b.txt')?.body.toString()).toBe('hello');
        } finally {
            server.close();
        }
    });
});
