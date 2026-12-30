import { tool } from 'ai';
import { z } from 'zod';

import { withoutRelaxingTools } from './finding-dismissal-gate';

const stub = () =>
    tool({
        description: 'stub',
        inputSchema: z.object({}),
        execute: jest.fn(),
    });

describe('withoutRelaxingTools', () => {
    const metadata = {
        KODUS_CREATE_MEMORY: { readOnlyHint: false, relaxesReview: true },
        KODUS_UPDATE_KODY_RULE: { readOnlyHint: false, relaxesReview: true },
        KODUS_CREATE_KODY_RULE: { readOnlyHint: false },
    };

    it('leaves out every tool that relaxes the review, so it can be neither offered nor called', () => {
        const tools = withoutRelaxingTools(
            {
                KODUS_CREATE_MEMORY: stub(),
                KODUS_UPDATE_KODY_RULE: stub(),
                KODUS_CREATE_KODY_RULE: stub(),
            },
            metadata,
        );

        expect(Object.keys(tools)).toEqual(['KODUS_CREATE_KODY_RULE']);
    });

    it('keeps every other tool as it was', () => {
        const grep = stub();
        const tools = withoutRelaxingTools({ grep }, metadata);

        expect(tools.grep).toBe(grep);
    });
});
