import { buildOperationCatalog, searchOperations } from './operation-catalog';
import { documentFixture } from './operations.fixture';

const catalog = buildOperationCatalog(
    documentFixture,
    new Set(['IssuesController_inline']),
);

describe('buildOperationCatalog', () => {
    it('lists only what a member can ask for and the agent can fill in', () => {
        expect(catalog.map((op) => op.id)).toEqual([
            'PullRequestController_getExecutions',
            'KodyRulesController_update',
        ]);
    });

    it('marks changes and leaves headers out of the input', () => {
        const [read, change] = catalog;
        expect(read.changes).toBe(false);
        expect(read.parameters.map((p) => p.name)).toEqual([
            'teamId',
            'status',
        ]);
        expect(change.changes).toBe(true);
    });

    it('resolves references, and ends on a schema that contains itself', () => {
        const text = JSON.stringify(catalog[1].body);
        expect(text).toContain('"title"');
        expect(text).not.toContain('$ref');
    });
});

describe('searchOperations', () => {
    it('finds by any form of the word, best first', () => {
        expect(searchOperations(catalog, 'updating rules', 5)[0].id).toBe(
            'KodyRulesController_update',
        );
        expect(
            searchOperations(catalog, 'pull requests executions', 5)[0].id,
        ).toBe('PullRequestController_getExecutions');
    });

    it('returns nothing for words that match nothing', () => {
        expect(searchOperations(catalog, 'the of a', 5)).toEqual([]);
        expect(searchOperations(catalog, 'zebra', 5)).toEqual([]);
    });
});
