function extractCallGraph(value) {
    if (typeof value === 'string') {
        const match = value.match(/<CallGraph>[\s\S]*?<\/CallGraph>/);
        if (match) {
            return match[0];
        }
        try {
            return extractCallGraph(JSON.parse(value));
        } catch {
            return null;
        }
    }

    if (!value || typeof value !== 'object') {
        return null;
    }

    for (const nested of Object.values(value)) {
        const graph = extractCallGraph(nested);
        if (graph) {
            return graph;
        }
    }
    return null;
}

// The variant travels with the case: the provider reads it to give the review
// no graph (`off`) or the captured one, instead of the one the stage would
// build from the checkout.
function applyCallGraphVariant(vars, variant) {
    const copy = { ...vars, callGraphVariant: variant };
    if (variant === 'off') {
        delete copy.callGraph;
        return copy;
    }
    if (variant === 'captured') {
        return copy;
    }
    if (variant === 'required') {
        if (
            typeof copy.callGraph !== 'string' ||
            !copy.callGraph.includes('<CallGraph>')
        ) {
            throw new Error(
                `${copy.caseId || 'unknown case'} has no captured call graph`,
            );
        }
        return copy;
    }
    throw new Error(`unknown call graph variant: ${variant}`);
}

/**
 * What the review stage gets as its call graph for one case: `off` gives it
 * none, a captured graph gives it that XML, and no entry (undefined) leaves
 * the stage building its own from the checkout.
 */
function callGraphOverride(vars = {}) {
    if (vars.callGraphVariant === 'off') {
        return { xml: '' };
    }
    if (
        typeof vars.callGraph === 'string' &&
        vars.callGraph.includes('<CallGraph>')
    ) {
        return { xml: vars.callGraph };
    }
    return undefined;
}

/**
 * The variant the review actually runs. The stage reads a call graph only
 * through a sandbox (`AgentReviewStage.buildCallGraph` returns none without
 * `sandboxHandle`), so with RECALL_SANDBOX=none every arm runs with no graph:
 * that run is labelled `off`, and one that asks for a graph is refused.
 * `off` reads no graph, so it runs without a sandbox whatever the cases carry.
 */
function effectiveCallGraphVariant(variant, { sandbox, capturedCases = 0 }) {
    if (variant === 'off' || sandbox !== 'none') {
        return variant;
    }
    if (variant === 'required' || capturedCases > 0) {
        throw new Error(
            `--call-graph=${variant} with ${capturedCases} captured graph(s) needs a sandbox: with RECALL_SANDBOX=none the review reads no call graph`,
        );
    }
    return 'off';
}

/**
 * Puts the graphs capture-private-callgraphs.js wrote (`{cases: {<caseId>:
 * {callGraph}}}`) into each case's `vars.callGraph`. Returns how many cases
 * received one.
 */
function mergeCapturedCallGraphs(tests, capture) {
    if (!capture || typeof capture.cases !== 'object' || !capture.cases) {
        throw new Error('call graph capture must have a cases object');
    }
    let merged = 0;
    const result = tests.map((test) => {
        const entry = capture.cases[test.vars?.caseId];
        if (!entry?.captured || typeof entry.callGraph !== 'string') {
            return test;
        }
        merged += 1;
        return { ...test, vars: { ...test.vars, callGraph: entry.callGraph } };
    });
    return { tests: result, merged };
}

module.exports = {
    extractCallGraph,
    applyCallGraphVariant,
    callGraphOverride,
    effectiveCallGraphVariant,
    mergeCapturedCallGraphs,
};
