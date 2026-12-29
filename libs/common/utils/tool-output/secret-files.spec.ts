import { isSecretFilePath, withoutSecretFileLines } from './secret-files';

/**
 * The name screen tests only a name's head and tail. These pin that a long
 * name is still judged by both ends, so the cheaper screen drops nothing the
 * old whole-name regex caught.
 */
describe('withoutSecretFileLines — name screen at both ends', () => {
    const long = 'a'.repeat(300);

    it.each([
        `config/${long}/server.pem:3:KEY`,
        `config/${long}/release.keystore:1:KEY`,
        `config/${long}/.env.production.local:2:API_TOKEN=x`,
        `home/${long}/.ssh/id_ed25519:1:KEY`,
        `CONFIG/${long}/SERVER.PEM:3:KEY`,
    ])('drops %s', (line) => {
        expect(withoutSecretFileLines(`src/a.ts:1:ok\n${line}`)).toBe(
            'src/a.ts:1:ok',
        );
    });

    it('keeps a long code line full of -N- boundaries', () => {
        const svg = `src/icon.tsx:4:      d="${Array.from(
            { length: 400 },
            (_, i) => `l-${i % 9}-${(i * 7) % 9}`,
        ).join(' ')}"`;
        expect(withoutSecretFileLines(svg)).toBe(svg);
    });
});

describe('isSecretFilePath — tool credential files', () => {
    it.each([
        '.npmrc',
        'packages/web/.npmrc',
        '.pypirc',
        '.netrc',
        '_netrc',
        '.git-credentials',
        '.pgpass',
        '.htpasswd',
        '.vault-token',
        'infra/terraform.tfstate',
        'infra/terraform.tfstate.backup',
        'infra/prod.tfvars',
        'infra/prod.tfvars.json',
        'kubeconfig',
        'ops/kubeconfig.prod',
        'home/.kube/config',
        'home/.aws/credentials',
        'home/.docker/config.json',
        'gcp/application_default_credentials.json',
        'keys/ci-service-account.json',
        'keys/serviceaccount-prod.json',
        'vault/team.kdbx',
        'INFRA/PROD.TFVARS',
    ])('refuses %s', (p) => {
        expect(isSecretFilePath(p)).toBe(true);
    });

    it.each([
        '.npmrc.example',
        'infra/prod.tfvars.sample',
        'ops/kubeconfig.template',
        'src/config.ts',
        'src/config/index.ts',
        'apps/web/config.json',
        'k8s/service-account.yaml',
        'docs/credentials.md',
        'infra/main.tf',
        '.env.example',
        'pkg/k8s/kubeconfig.go',
        'src/kubeconfig.ts',
        'tools/kubeconfig.py',
    ])('reads %s', (p) => {
        expect(isSecretFilePath(p)).toBe(false);
    });

    it('still refuses a private key whatever its name ends with', () => {
        expect(isSecretFilePath('certs/id_rsa.example')).toBe(true);
    });

    it.each([
        'infra/terraform.tfstate:12:"secret": "x"',
        'home/.aws/credentials:2:aws_secret_access_key = x',
        'web/.npmrc:1://registry.npmjs.org/:_authToken=x',
        'home/.kube/config-3-    token: x',
        'keys/ci-service-account.json:4:"private_key": "x"',
        'ops/kubeconfig.prod',
        'infra/terraform.tfstate.backup.1:12:"secret": "x"',
        'infra/terraform.tfstate.1700000000.backup:12:"secret": "x"',
    ])('drops grep lines from %s', (line) => {
        expect(withoutSecretFileLines(`src/a.ts:1:ok\n${line}`)).toBe(
            'src/a.ts:1:ok',
        );
    });

    it.each(
        [
            ['.aws', 'credentials'],
            ['.kube', 'config'],
            ['.docker', 'config.json'],
        ].flatMap(([folder, name]) =>
            [
                `${folder}/${name}`,
                `${folder}/./${name}`,
                `${folder}//${name}`,
                `${folder}/x/../${name}`,
                `./home/${folder}/././${name}`,
                `/home/${folder}/x/y/../../${name}`,
                `${folder}/${name}/.`,
                `${folder}/${name}/x/..`,
                `${folder}\\${name}`,
            ].flatMap((p) => [`${p}:2:value`, `${p}-3-value`]),
        ),
    )('drops the grep line %s, however the path is spelled', (line) => {
        expect(withoutSecretFileLines(`src/a.ts:1:ok\n${line}`)).toBe(
            'src/a.ts:1:ok',
        );
    });

    it.each([
        '.aws/../credentials:1:x',
        '.kube/x/config:1:x',
        '.docker/../app/config.json:1:{}',
        'docs/aws/./credentials:1:x',
    ])('keeps the grep line %s', (line) => {
        expect(withoutSecretFileLines(line)).toBe(line);
    });

    it('keeps grep lines from ordinary config files', () => {
        const out =
            'src/config.ts:3:export const x = 1\napps/web/config.json:2:{}';
        expect(withoutSecretFileLines(out)).toBe(out);
    });
});
