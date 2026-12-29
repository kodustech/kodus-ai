const {
    extractCallGraph,
    applyCallGraphVariant,
    callGraphOverride,
    effectiveCallGraphVariant,
    mergeCapturedCallGraphs,
} = require('./callgraph-context');
const { graphContextFor } = require('../shared/review-stage');

describe('call graph evaluation context', () => {
    const graph =
        '<CallGraph><ChangedFunction name="save" file="src/service.ts" lines="1-2" tested="false" status="modified" /></CallGraph>';

    it('extracts the graph recorded inside a real trace input', () => {
        expect(
            extractCallGraph({
                review: {
                    callGraph: graph,
                },
            }),
        ).toBe(graph);
    });

    it('does not manufacture a graph when a trace has none', () => {
        expect(extractCallGraph({ review: { changedFiles: [] } })).toBeNull();
    });

    it('removes captured graph context for the control arm', () => {
        expect(
            applyCallGraphVariant(
                { callGraph: graph, caseId: 'case-a' },
                'off',
            ),
        ).toEqual({ caseId: 'case-a', callGraphVariant: 'off' });
    });

    it('keeps captured graph context for the treatment arm', () => {
        expect(
            applyCallGraphVariant(
                { callGraph: graph, caseId: 'case-a' },
                'captured',
            ),
        ).toEqual({
            callGraph: graph,
            caseId: 'case-a',
            callGraphVariant: 'captured',
        });
    });

    it('rejects a treatment case without a graph from a real trace', () => {
        expect(() =>
            applyCallGraphVariant({ caseId: 'case-a' }, 'required'),
        ).toThrow('case-a has no captured call graph');
    });
    it('gives the review no graph in the off arm and the captured one otherwise', async () => {
        const built = {
            generateContext: jest.fn(),
            generateContextLegacy: jest.fn().mockResolvedValue('built'),
        };
        const off = graphContextFor(
            built,
            callGraphOverride(
                applyCallGraphVariant({ caseId: 'a', callGraph: graph }, 'off'),
            ),
        );
        const captured = graphContextFor(
            built,
            callGraphOverride(
                applyCallGraphVariant(
                    { caseId: 'a', callGraph: graph },
                    'captured',
                ),
            ),
        );

        await expect(off.generateContextLegacy()).resolves.toBe('');
        await expect(captured.generateContextLegacy()).resolves.toBe(graph);
        expect(built.generateContextLegacy).not.toHaveBeenCalled();
        expect(
            graphContextFor(
                built,
                callGraphOverride(
                    applyCallGraphVariant({ caseId: 'b' }, 'captured'),
                ),
            ),
        ).toBe(built);
    });

    it('loads the captured graphs into the cases by caseId', () => {
        const { tests, merged } = mergeCapturedCallGraphs(
            [{ vars: { caseId: 'a' } }, { vars: { caseId: 'b' } }],
            {
                cases: {
                    a: { captured: true, callGraph: graph },
                    b: { captured: false },
                },
            },
        );

        expect(merged).toBe(1);
        expect(tests[0].vars.callGraph).toBe(graph);
        expect(tests[1].vars.callGraph).toBeUndefined();
        expect(applyCallGraphVariant(tests[0].vars, 'required').callGraph).toBe(
            graph,
        );
    });
    it('labels a run without a sandbox as off and refuses one that asks for a graph', () => {
        expect(
            effectiveCallGraphVariant('captured', {
                sandbox: 'none',
                capturedCases: 0,
            }),
        ).toBe('off');
        expect(() =>
            effectiveCallGraphVariant('required', {
                sandbox: 'none',
                capturedCases: 3,
            }),
        ).toThrow('needs a sandbox');
        expect(() =>
            effectiveCallGraphVariant('captured', {
                sandbox: 'none',
                capturedCases: 2,
            }),
        ).toThrow('needs a sandbox');
        expect(
            effectiveCallGraphVariant('required', {
                sandbox: 'alive',
                capturedCases: 3,
            }),
        ).toBe('required');
    });
    it('runs --call-graph=off without a sandbox even when cases carry a graph', () => {
        expect(
            effectiveCallGraphVariant('off', {
                sandbox: 'none',
                capturedCases: 3,
            }),
        ).toBe('off');
    });
});
