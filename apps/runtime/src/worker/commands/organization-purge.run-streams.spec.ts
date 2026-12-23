import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';

import { FileRunStreamStore } from '@libs/runtime/run/adapters/file-run-stream.store';
import { InMemoryRunProjectionStore, InMemoryRunStreamStore } from '@libs/runtime/run/testing';
import { RuntimeMetrics } from '@libs/runtime/telemetry';

import { createCa } from '../../hub/ca/x509';
import { CellHub } from '../../hub/cell-hub';
import { InternalController } from '../../hub/http/internal.controller';
import { InMemoryHubStore } from '../../hub/testing';
import { InMemoryEvidenceStore } from '../../shared/evidence/testing';
import { InMemoryOrganizationPurgeStore } from '../../shared/persistence/testing';
import { HubClient, HubRunStreamPurger } from '../env/hub-environment-runtime';
import { OrganizationPurgeRequestedHandler } from './organization-purge.handler';

// The organization purge and the Run streams kept as files (RUNTIME_STREAM_DIR): the directory is the hub's, the purge
// runs in the worker, which does not mount it. The worker asks the hub over its internal listener; here the request is
// carried to the real controller and hub in process, over a real directory.

const AT = '2026-11-20T10:00:00.000Z';
const command = { organizationId: 'org-a', requestedAt: AT, reason: 'organization_deleted' };
const event = { type: 'state' as const, at: AT, data: {} };

const filesUnder = async (dir: string): Promise<string[]> => {
    const entries = await fs.readdir(dir, { recursive: true, withFileTypes: true });
    return entries.filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath, e.name))).sort();
};

/** A hub over `dir`: with the file store it appends to the directory; with Postgres (a stand-in here) it only still holds it. */
function hubOver(dir: string, store: 'file' | 'postgres') {
    const files = new FileRunStreamStore(dir);
    const hub = new CellHub(new InMemoryHubStore(), store === 'file' ? files : new InMemoryRunStreamStore(), new RuntimeMetrics(), { replicaId: 'r1', replicaUrl: 'http://hub', ca: createCa('purge streams spec CA'), log: () => undefined, streamFiles: files });
    return { hub, controller: new InternalController(hub), files };
}

/** The worker's client, its requests answered by the hub's controller the way the internal listener routes them. */
function workerSide(controller: InternalController | null) {
    const requests: string[] = [];
    const client = new HubClient({
        hubBaseUrl: 'http://hub',
        cellDirectory: {} as never,
        postImpl: async (url) => {
            requests.push(url);
            const m = /^http:\/\/hub\/internal\/organizations\/([^/]+)\/run-streams-purge$/.exec(url);
            if (!m || !controller) return { status: 404, text: JSON.stringify({ statusCode: 404, message: 'Not Found' }) };
            return { status: 200, text: JSON.stringify(await controller.purgeRunStreams(decodeURIComponent(m[1]))) };
        },
    });
    const projection = new InMemoryRunProjectionStore();
    const purge = new InMemoryOrganizationPurgeStore();
    const releaser = { release: async () => undefined };
    const handler = new OrganizationPurgeRequestedHandler({ stop: async () => 'stop' as never }, projection, purge, releaser, new InMemoryEvidenceStore(), null, new HubRunStreamPurger(client));
    return { handler, purge, requests };
}

describe('organization purge: the Run streams on the hub directory', () => {
    let dir: string;
    beforeEach(async () => {
        dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rt-purge-streams-'));
    });
    afterEach(() => fs.rm(dir, { recursive: true, force: true }));

    it("removes the organization's stream files from the hub directory, and leaves another organization's", async () => {
        const { hub, controller } = hubOver(dir, 'file');
        await hub.appendRunEvent('org-a', 'run-1', event);
        await hub.appendRunEvent('org-a', 'run-2', event);
        await hub.appendRunEvent('org-b', 'run-9', event);
        const { handler, purge, requests } = workerSide(controller);
        purge.rows.set('org-a', { runtime_runs: 2 });
        purge.rows.set('org-b', { runtime_runs: 1 });

        await handler.handle(command);

        expect(requests).toEqual(['http://hub/internal/organizations/org-a/run-streams-purge']);
        expect(await filesUnder(dir)).toEqual(['org-b/streams/run-9.jsonl']);
        expect(purge.rows.get('org-a')).toBeUndefined();
        expect(purge.rows.get('org-b')).toEqual({ runtime_runs: 1 });
    });

    it('removes the files written before a switch to Postgres too', async () => {
        await new FileRunStreamStore(dir).append('org-a', 'run-old', event);
        const { handler } = workerSide(hubOver(dir, 'postgres').controller);
        await handler.handle(command);
        expect(await filesUnder(dir)).toEqual([]);
    });

    it('with a hub that has no such route the rows still go and the files stay, as before the route existed', async () => {
        await new FileRunStreamStore(dir).append('org-a', 'run-1', event);
        const { handler, purge } = workerSide(null);
        purge.rows.set('org-a', { runtime_runs: 1 });
        await handler.handle(command);
        expect(purge.rows.get('org-a')).toBeUndefined();
        expect(await filesUnder(dir)).toEqual(['org-a/streams/run-1.jsonl']);
    });
});
