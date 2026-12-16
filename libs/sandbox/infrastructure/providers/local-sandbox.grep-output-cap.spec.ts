import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { LocalSandboxService } from './local-sandbox.service';

/**
 * #3087: a name that matches more than the 5 MB stdout cap (a generic symbol
 * name in generated docs) made `grep` throw ERR_CHILD_PROCESS_STDIO_MAXBUFFER.
 * The Kody Rules that need symbol references then went unjudged on the file.
 * The lookup now answers with the complete matches captured before the cap
 * and a truncation marker.
 */
describe('LocalSandboxService grep - output over the stdout cap', () => {
    let repo: string;
    let rc: any;

    beforeAll(() => {
        repo = fs.mkdtempSync(path.join(os.tmpdir(), 'kodus-grep-cap-'));
        const line = 'retrieve ' + 'x'.repeat(200) + '\n';
        fs.writeFileSync(
            path.join(repo, 'generated.txt'),
            line.repeat(Math.ceil((6 * 1024 * 1024) / line.length)),
        );
        rc = (new LocalSandboxService({} as any) as any).buildRemoteCommands(
            repo,
        );
    });

    afterAll(() => {
        fs.rmSync(repo, { recursive: true, force: true });
    });

    it('returns the matches captured before the cap instead of throwing', async () => {
        const out: string = await rc.grep('retrieve', '.');
        const lines = out.split('\n');

        expect(lines[0]).toBe('./generated.txt:1:retrieve ' + 'x'.repeat(200));
        expect(out.endsWith('\n[output truncated]')).toBe(true);
        expect(lines[lines.length - 1]).toBe('[output truncated]');
    });
});
