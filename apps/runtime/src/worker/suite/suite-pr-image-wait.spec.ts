import { loadRuntimeConfig } from '../../shared/config';
import { PR_IMAGE_WAIT_MS } from './suite-engine';

// Two sources bound the wait for a PR image: the suite engine's cap on a shard's claim and the hub's own wait. The engine must not
// give up before the hub does, or a shard asks for a host the hub still holds an image for.
describe('the waits for the PR image', () => {
    it("the engine's cap is at least the hub's default wait, so the two cannot drift", () => {
        expect(PR_IMAGE_WAIT_MS).toBeGreaterThanOrEqual(loadRuntimeConfig({}).prImageWaitMs);
    });
});
