import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// betterleaks and osv-scanner run inside the review sandbox on every PR. Their
// release binaries were linked with a Go and with libraries that have since
// had security fixes, so the three places that install them build them from
// pinned source instead. These checks keep the three equal and keep the
// release download from coming back.

const root = join(__dirname, '..', '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

const DOCKERFILES = [
    'docker/Dockerfile',
    'apps/runtime-cell/sandbox-image/Dockerfile',
];
const TEMPLATE = 'e2b-sandbox/template.ts';

const arg = (text: string, name: string) =>
    text.match(new RegExp(`^ARG ${name}=(\\S+)$`, 'm'))?.[1];
const constant = (text: string, name: string) =>
    text.match(new RegExp(`const ${name} = '([^']+)';`))?.[1];

const goMinor = (version: string) => version.split('.').map(Number);
const atLeast = (version: string, floor: string) => {
    const [a, b] = [goMinor(version), goMinor(floor)];
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
        if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
    }
    return true;
};

describe('analyzer binaries are built from pinned source', () => {
    const template = read(TEMPLATE);
    const expected = {
        BETTERLEAKS_VERSION: constant(template, 'betterleaksVersion'),
        BETTERLEAKS_COMMIT: constant(template, 'betterleaksCommit'),
        OSV_SCANNER_VERSION: constant(template, 'osvScannerVersion'),
        OSV_SCANNER_COMMIT: constant(template, 'osvScannerCommit'),
    };

    it('pins a version and a full commit in the E2B template', () => {
        expect(expected.BETTERLEAKS_VERSION).toBeDefined();
        expect(expected.OSV_SCANNER_VERSION).toBeDefined();
        expect(expected.BETTERLEAKS_COMMIT).toMatch(/^[0-9a-f]{40}$/);
        expect(expected.OSV_SCANNER_COMMIT).toMatch(/^[0-9a-f]{40}$/);
    });

    it('builds with a Go that has the security fixes', () => {
        expect(atLeast(constant(template, 'goVersion') ?? '0', '1.27.5')).toBe(
            true,
        );
        for (const file of DOCKERFILES) {
            const go = read(file).match(
                /golang:(\d+\.\d+\.\d+)-\S+@sha256:[0-9a-f]{64} AS analyzer-build/,
            );
            expect({ file, go: go?.[1] }).toEqual({ file, go: expect.any(String) });
            expect(atLeast(go![1], '1.27.5')).toBe(true);
        }
    });

    it.each(DOCKERFILES)('%s uses the same versions and commits', (file) => {
        const text = read(file);
        for (const [name, value] of Object.entries(expected)) {
            expect({ name, value: arg(text, name) }).toEqual({ name, value });
        }
    });

    it.each([...DOCKERFILES, TEMPLATE])(
        '%s takes the fixed modules and never the release binary',
        (file) => {
            const text = read(file);
            expect(text).not.toMatch(/betterleaks\/releases\/download/);
            expect(text).not.toMatch(/osv-scanner\/releases\/download/);
            expect(text).toContain(
                'go get github.com/klauspost/compress@v1.20.2 golang.org/x/net@v0.64.0',
            );
            // osv-scanner's own x/net bump.
            expect(text).toContain('go get golang.org/x/net@v0.64.0');
            expect(text).toMatch(/rev-parse HEAD\)" = "\$\{?BETTERLEAKS_COMMIT|rev-parse HEAD\)" = "\$\{betterleaksCommit\}/);
            expect(text).toMatch(/rev-parse HEAD\)" = "\$\{?OSV_SCANNER_COMMIT|rev-parse HEAD\)" = "\$\{osvScannerCommit\}/);
        },
    );

    it('copies the built binaries into the images', () => {
        expect(read('docker/Dockerfile')).toMatch(
            /COPY --from=analyzer-build \/out\/betterleaks \/usr\/local\/bin\/betterleaks/,
        );
        expect(read('docker/Dockerfile')).toMatch(
            /COPY --from=analyzer-build \/out\/osv-scanner \/usr\/local\/bin\/osv-scanner/,
        );
        expect(read('apps/runtime-cell/sandbox-image/Dockerfile')).toMatch(
            /COPY --from=analyzer-build \/out\/betterleaks \/out\/osv-scanner \/usr\/local\/bin\//,
        );
    });
});
