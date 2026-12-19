import 'reflect-metadata';

import { NotFoundException } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';

import { IS_PUBLIC_KEY } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';

import { RuntimePublicEvidenceController } from '../runtime-public-evidence.controller';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function fakeResponse() {
    const headers: Record<string, string> = {};
    const res = {
        statusCode: 0,
        body: undefined as Buffer | undefined,
        status(code: number) {
            res.statusCode = code;
            return res;
        },
        setHeader(name: string, value: string) {
            headers[name.toLowerCase()] = value;
        },
        end(body: Buffer) {
            res.body = body;
        },
    };
    return { res, headers };
}

describe('RuntimePublicEvidenceController', () => {
    it('is public (GitHub camo fetches with no login) and its path avoids the ALB webhook rule', () => {
        expect(Reflect.getMetadata(IS_PUBLIC_KEY, RuntimePublicEvidenceController)).toBe(true);
        const path = `${Reflect.getMetadata(PATH_METADATA, RuntimePublicEvidenceController)}/${Reflect.getMetadata(PATH_METADATA, RuntimePublicEvidenceController.prototype.getImage)}`;
        expect(path).toBe('runtime/public/evidence/:token');
        expect(path).not.toMatch(/webhook/i);
    });

    it('serves the image with the stored type and the headers that keep it an image', async () => {
        const execute = jest.fn().mockResolvedValue({ body: PNG, contentType: 'image/png', maxAgeSeconds: 600 });
        const { res, headers } = fakeResponse();
        await new RuntimePublicEvidenceController({ execute } as any).getImage('A'.repeat(43), res as any);
        expect(execute).toHaveBeenCalledWith('A'.repeat(43));
        expect(res.statusCode).toBe(200);
        expect(res.body?.equals(PNG)).toBe(true);
        expect(headers).toMatchObject({
            'content-type': 'image/png',
            'content-length': String(PNG.length),
            'cache-control': 'public, max-age=600',
            'x-content-type-options': 'nosniff',
            'content-security-policy': "default-src 'none'; sandbox",
            'cross-origin-resource-policy': 'cross-origin',
            'referrer-policy': 'no-referrer',
        });
    });

    it('a refused token is the use case 404, never cached', async () => {
        const execute = jest.fn().mockRejectedValue(new NotFoundException('Not found'));
        const { res, headers } = fakeResponse();
        await expect(new RuntimePublicEvidenceController({ execute } as any).getImage('nope', res as any)).rejects.toBeInstanceOf(NotFoundException);
        expect(headers['cache-control']).toBe('no-store');
        expect(res.body).toBeUndefined();
    });
});
