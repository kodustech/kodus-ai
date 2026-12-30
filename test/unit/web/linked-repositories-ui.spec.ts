/**
 * Unit coverage for linked-repositories settings form helpers (#1576).
 * Pure invariants: normalize + soft cap + case-insensitive dedupe.
 */

import {
    MAX_LINKED_REPOSITORIES,
    MAX_SCAN_LINKED_REPOSITORIES,
} from '../../../libs/ee/linked-repositories/domain/linked-repository.types';
import {
    addLinkedRepository,
    MAX_LINKED_REPOSITORIES_UI,
    normalizeLinkedRepositories,
    REVIEWED_LINKED_REPOSITORIES_UI,
} from '../../../apps/web/src/features/ee/linked-repositories/linked-repositories-state';

describe('linked-repositories UI invariants', () => {
    it('normalizes empty/malformed values to []', () => {
        expect(normalizeLinkedRepositories(undefined)).toEqual([]);
        expect(normalizeLinkedRepositories(null)).toEqual([]);
        expect(
            normalizeLinkedRepositories([{ repository: '' } as any]),
        ).toEqual([]);
        expect(
            normalizeLinkedRepositories([
                { repository: 'org/api' },
                { repository: '  ' },
            ]),
        ).toEqual([{ repository: 'org/api' }]);
    });

    it('adds a link until the soft cap, then no-ops', () => {
        const names = Array.from({ length: 10 }, (_, i) => `org/r${i}`);
        const links = names.reduce(addLinkedRepository, []);
        expect(links.map((l) => l.repository)).toEqual(names);
        expect(addLinkedRepository(links, 'org/more')).toEqual(links);
    });

    it('mirrors the limits the backend reads with', () => {
        expect(MAX_LINKED_REPOSITORIES_UI).toBe(MAX_SCAN_LINKED_REPOSITORIES);
        expect(REVIEWED_LINKED_REPOSITORIES_UI).toBe(MAX_LINKED_REPOSITORIES);
    });

    it('dedupes case-insensitively when adding', () => {
        let links = addLinkedRepository([], 'org/Backend-API');
        links = addLinkedRepository(links, 'org/backend-api');
        expect(links).toHaveLength(1);
        expect(links[0].repository).toBe('org/Backend-API');
    });
});
