import { cloudConfig, modulesOf } from './cloud-connection';

const stored = (modules: object) => ({
    name: 'prod',
    provider: 'aws',
    region: 'us-east-1',
    roleArn: 'arn:aws:iam::123456789012:role/kodus-x',
    buckets: [],
    modules,
});

it('parses a connection stored with the retired cost module, without it', () => {
    const parsed = cloudConfig.parse(
        stored({ posture: true, threats: true, cost: true }),
    );
    expect(parsed.modules).toEqual({
        posture: true,
        threats: true,
        keys: false,
        governance: false,
        instances: false,
        activity: false,
        network: false,
        access: false,
    });
    expect(modulesOf(parsed)).toEqual(['posture', 'threats']);
    expect(modulesOf({ modules: { cost: true } as never })).toEqual([]);
});

it('still refuses any other unknown module', () => {
    expect(cloudConfig.safeParse(stored({ admin: true })).success).toBe(false);
});

it('defaults the modules of a connection stored before modules', () => {
    const { modules: _none, ...old } = stored({});
    expect(cloudConfig.parse(old).modules).toEqual({
        posture: true,
        threats: false,
        keys: false,
        governance: false,
        instances: false,
        activity: false,
        network: false,
        access: false,
    });
});
