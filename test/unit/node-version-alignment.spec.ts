import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';

// Every image and workflow that runs Kodus's own code uses the Node release
// in .nvmrc, so a security release is taken everywhere by one change.
// Customer-app fixtures (Dockerfiles a customer would write) are not ours
// and stay out of this list.
const ROOT = join(__dirname, '../..');
const read = (path: string) => readFileSync(join(ROOT, path), 'utf8');
const NODE = read('.nvmrc').trim();

const IMAGE_FILES = [
    'docker/Dockerfile',
    'docker/Dockerfile.dev',
    'docker/Dockerfile.web',
    'docker/Dockerfile.web.dev',
    'docker/Dockerfile.railway',
    'docker-compose.dev.yml',
    'docker-compose.runtime.yml',
    'apps/runtime-cell/browser-runner/Dockerfile',
    'apps/runtime-cell/sandbox-image/Dockerfile',
];

const withoutComments = (content: string) =>
    content
        .split('\n')
        .filter((line) => !/^\s*#/.test(line))
        .join('\n');

const nodeImages = (content: string) =>
    [...withoutComments(content).matchAll(/\bnode:([0-9][^\s@"']*)(@sha256:[0-9a-f]{64})?/g)].map(
        ([, tag, digest]) => ({ tag, digest }),
    );

describe('Node version alignment', () => {
    it('.nvmrc names an exact release', () => {
        expect(NODE).toMatch(/^\d+\.\d+\.\d+$/);
    });

    it.each(IMAGE_FILES)('%s uses the .nvmrc release, pinned by digest', (file) => {
        const images = nodeImages(read(file));

        expect(images.length).toBeGreaterThan(0);
        for (const { tag, digest } of images) {
            expect(tag.split('-')[0]).toBe(NODE);
            expect(digest).toBeDefined();
        }
    });

    it('every workflow that sets up Node reads .nvmrc', () => {
        const dir = join(ROOT, '.github/workflows');
        const pinned = readdirSync(dir)
            .filter((name) => /\.ya?ml$/.test(name))
            .flatMap((name) =>
                readFileSync(join(dir, name), 'utf8')
                    .split('\n')
                    .filter((line) => /^\s*node-version:/.test(line))
                    .map((line) => `${name}: ${line.trim()}`),
            );

        expect(pinned).toEqual([]);
    });
});
