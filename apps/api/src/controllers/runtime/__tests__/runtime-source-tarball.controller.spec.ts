import { BadGatewayException } from '@nestjs/common';
import { Readable } from 'node:stream';

import { SourceTarballBusyException } from '@libs/runtime/api/application/use-cases/source-tarball.use-case';
import { SOURCE_AUTHORIZE_PATH, SOURCE_REDEEM_PATH, SOURCE_SCOPE_HEADER } from '@libs/runtime/run/source-ticket';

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

        const ok = new RuntimeSourceTarballController({ execute: jest.fn().mockResolvedValue({ stream: Readable.from([Buffer.from('x')]), contentLength: 1, scope: 'f'.repeat(32) }) } as any);
        const served = response();
        const file = await ok.downloadSource({}, served);
        expect(file.getHeaders()).toMatchObject({ type: 'application/gzip', length: 1 });
        expect(served.headers[SOURCE_SCOPE_HEADER]).toBe('f'.repeat(32));
    });

    it('authorize answers { scope } from the use case, and 503 busy with Retry-After', async () => {
        const authorize = jest.fn().mockResolvedValue({ scope: 'a'.repeat(32) });
        const controller = new RuntimeSourceTarballController({ authorize } as any);
        await expect(controller.authorizeSource({ ticket: 't' }, response())).resolves.toEqual({ scope: 'a'.repeat(32) });
        expect(authorize).toHaveBeenCalledWith({ body: { ticket: 't' } });

        const busy = new RuntimeSourceTarballController({ authorize: jest.fn().mockRejectedValue(new SourceTarballBusyException()) } as any);
        const res = response();
        await expect(busy.authorizeSource({}, res)).rejects.toBeInstanceOf(SourceTarballBusyException);
        expect(res.headers['Retry-After']).toBe('5');
    });

    it('serves the paths the worker calls (SOURCE_REDEEM_PATH, SOURCE_AUTHORIZE_PATH)', () => {
        const base = Reflect.getMetadata('path', RuntimeSourceTarballController);
        const proto = RuntimeSourceTarballController.prototype;
        expect(`${base}/${Reflect.getMetadata('path', proto.downloadSource)}`).toBe(SOURCE_REDEEM_PATH);
        expect(`${base}/${Reflect.getMetadata('path', proto.authorizeSource)}`).toBe(SOURCE_AUTHORIZE_PATH);
    });
});
