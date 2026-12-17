import { generateKeyPairSync } from 'node:crypto';
import {
    CloudSignerUnavailableError,
    OpenBaoCloudSigner,
} from './cloud-signer';

const id = 'c_' + 'b'.repeat(32);
const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
const key = (extra: Record<string, unknown> = {}) => ({
    status: 200,
    body: JSON.stringify({
        data: {
            type: 'rsa-2048',
            exportable: false,
            latest_version: 2,
            min_decryption_version: 2,
            keys: { '1': { public_key: pem }, '2': { public_key: pem } },
            ...extra,
        },
    }),
});
const quiet = { error: jest.fn() };

it('signs with the latest version and publishes only versions still allowed to verify', async () => {
    const request = jest
        .fn()
        .mockResolvedValueOnce(key())
        .mockResolvedValueOnce({
            status: 200,
            body: JSON.stringify({
                data: {
                    signature:
                        'vault:v2:' + Buffer.from('sig').toString('base64'),
                },
            }),
        });
    const signer = new OpenBaoCloudSigner(
        request,
        'deep-scan-transit',
        Date.now,
        quiet,
    );
    const token = await signer.jwt(id, { sub: id });
    expect(
        JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString())
            .kid,
    ).toBe(id + '.v2');
    expect(token.split('.')[2]).toBe(Buffer.from('sig').toString('base64url'));
    expect(request.mock.calls[1]).toEqual([
        'POST',
        `/v1/deep-scan-transit/sign/cloud-${id}/sha2-256`,
        expect.objectContaining({
            signature_algorithm: 'pkcs1v15',
            key_version: 2,
        }),
    ]);
    expect((await signer.publicKeys(id)).map((k) => k.kid)).toEqual([
        id + '.v2',
    ]);
    // Cached: one read for both calls.
    expect(request).toHaveBeenCalledTimes(2);
});

it.each([
    ['an exportable key', key({ exportable: true })],
    ['another key type', key({ type: 'aes256-gcm96' })],
    ['a refusal', { status: 403, body: '' }],
])('refuses %s, with a fixed error and a log line', async (_, response) => {
    const logger = { error: jest.fn() };
    const signer = new OpenBaoCloudSigner(
        jest.fn().mockResolvedValue(response),
        'deep-scan-transit',
        Date.now,
        logger,
    );
    await expect(signer.jwt(id, {})).rejects.toThrow(
        CloudSignerUnavailableError,
    );
    expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({
            message: 'deep_scan.cloud_signer.unavailable',
        }),
    );
});

it('refuses a signature from another key version', async () => {
    const request = jest
        .fn()
        .mockResolvedValueOnce(key())
        .mockResolvedValueOnce({
            status: 200,
            body: JSON.stringify({ data: { signature: 'vault:v1:c2ln' } }),
        });
    const signer = new OpenBaoCloudSigner(
        request,
        'deep-scan-transit',
        Date.now,
        quiet,
    );
    await expect(signer.jwt(id, {})).rejects.toThrow('sign malformed');
});

it('never builds a path from an id that is not a connection id', async () => {
    const request = jest.fn();
    const signer = new OpenBaoCloudSigner(
        request,
        'deep-scan-transit',
        Date.now,
        quiet,
    );
    await expect(signer.create('../../sys/mounts')).rejects.toThrow(
        'id refused',
    );
    expect(request).not.toHaveBeenCalled();
});

it('treats a key already gone as removed', async () => {
    const request = jest
        .fn()
        .mockResolvedValueOnce({ status: 400, body: '' })
        .mockResolvedValueOnce({ status: 404, body: '' });
    const signer = new OpenBaoCloudSigner(
        request,
        'deep-scan-transit',
        Date.now,
        quiet,
    );
    await expect(signer.remove(id)).resolves.toBeUndefined();
});
