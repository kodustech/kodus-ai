import { tool } from 'ai';
import { z } from 'zod';

import {
    FINDING_DISMISSAL_REFUSAL,
    refuseRelaxingTools,
} from './finding-dismissal-gate';

const stub = (execute: jest.Mock) =>
    tool({
        description: 'stub',
        inputSchema: z.object({}),
        execute,
    });

describe('refuseRelaxingTools', () => {
    const metadata = {
        KODUS_CREATE_MEMORY: { readOnlyHint: false, relaxesReview: true },
        KODUS_CREATE_KODY_RULE: { readOnlyHint: false },
    };

    it('refuses a tool that relaxes the review, without running it', async () => {
        const execute = jest.fn().mockResolvedValue('saved');
        const tools = refuseRelaxingTools(
            { KODUS_CREATE_MEMORY: stub(execute) },
            metadata,
        );

        const result = await tools.KODUS_CREATE_MEMORY.execute!(
            {},
            {} as never,
        );

        expect(result).toBe(FINDING_DISMISSAL_REFUSAL);
        expect(String(result)).toMatch(/not been performed/i);
        expect(execute).not.toHaveBeenCalled();
    });

    it('lets every other tool through', async () => {
        const execute = jest.fn().mockResolvedValue('created');
        const tools = refuseRelaxingTools(
            { KODUS_CREATE_KODY_RULE: stub(execute), grep: stub(execute) },
            metadata,
        );

        await expect(
            tools.KODUS_CREATE_KODY_RULE.execute!({}, {} as never),
        ).resolves.toBe('created');
        await expect(tools.grep.execute!({}, {} as never)).resolves.toBe(
            'created',
        );
    });
});
