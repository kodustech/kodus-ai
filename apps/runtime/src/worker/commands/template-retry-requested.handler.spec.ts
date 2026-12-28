import { RUNTIME_CONTROL_ROUTING_KEY } from '@libs/runtime/run';
import { RuntimeCommandName, runtimeCommandOutboxMessage } from '@libs/runtime/contracts/runtime-commands';

import { TemplateRetryRequestedHandler } from './command-handlers';
import { InMemoryCommandStore } from '../../shared/persistence/testing';

const AT = '2026-12-05T10:00:00.000Z';
const body = (patch: Record<string, unknown> = {}) => ({ environmentId: 'env-1', organizationId: 'org-1', requestedBy: { userId: 'u-1' }, requestedAt: AT, ...patch });

describe('when an org admin asks to try an environment template again', () => {
    it('releases the stopped templates of that environment only, and logs it without secrets', async () => {
        const commands = new InMemoryCommandStore();
        const handler = new TemplateRetryRequestedHandler(commands);
        const log = jest.spyOn((handler as any).logger, 'log').mockImplementation(() => undefined);
        expect(handler.event).toBe(RuntimeCommandName.EnvironmentTemplateRetryRequested);
        expect(await handler.handle(body())).toBeUndefined();
        expect(commands.releasedTemplates).toEqual([{ organizationId: 'org-1', environmentId: 'env-1' }]);
        expect(log).toHaveBeenCalledWith({ msg: 'template.retries_released', organizationId: 'org-1', environmentId: 'env-1', templates: 1 });
    });

    it('dead-letters a message that is not a retry request', async () => {
        const commands = new InMemoryCommandStore();
        const r = await new TemplateRetryRequestedHandler(commands).handle(body({ environmentId: undefined }));
        expect(r).toMatchObject({ invalid: 'invalid template retry' });
        expect(commands.releasedTemplates).toEqual([]);
    });

    it('goes on the control queue, not behind the Run backlog', () => {
        const m = runtimeCommandOutboxMessage(RuntimeCommandName.EnvironmentTemplateRetryRequested, body() as any, 'm1');
        expect(m.routingKey).toBe(RUNTIME_CONTROL_ROUTING_KEY);
    });
});
