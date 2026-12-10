import { BadGatewayException } from '@nestjs/common';
import { Readable } from 'node:stream';

import { SourceTarballBusyException } from '@libs/runtime/api/application/use-cases/source-tarball.use-case';

import { RuntimeSourceTarballController } from '../runtime-source-tarball.controller';

function response() {
    return { headers: {} as Record<string, string>, writableEnded: false, once: jest.fn(), setHeader(name: string, value: string) { this.headers[name] = value; } };
}

describe('RuntimeSourceTarballController', () => {
    it('a busy product answers 503 with Retry-After, so the worker waits before it redeems again', async () => {
        const controller = new RuntimeSourceTarballController({ execute: jest.fn().mockRejectedValue(new SourceTarballBusyException()) } as any);
        const res = response();
        const error = await controller.downloadSource({}, res).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(SourceTarballBusyException);
        expect((error as SourceTarballBusyException).getStatus()).toBe(503);
        expect(res.headers['Retry-After']).toBe('5');
    });

    it('other refusals carry no Retry-After; a served tarball is a gzip stream', async () => {
        const failing = new RuntimeSourceTarballController({ execute: jest.fn().mockRejectedValue(new BadGatewayException('x')) } as any);
        const res = response();
        await expect(failing.downloadSource({}, res)).rejects.toBeInstanceOf(BadGatewayException);
        expect(res.headers).toEqual({});

        const ok = new RuntimeSourceTarballController({ execute: jest.fn().mockResolvedValue({ stream: Readable.from([Buffer.from('x')]), contentLength: 1 }) } as any);
        const file = await ok.downloadSource({}, response());
        expect(file.getHeaders()).toMatchObject({ type: 'application/gzip', length: 1 });
    });
});
