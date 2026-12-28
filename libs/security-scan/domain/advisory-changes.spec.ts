import { advisoryChangeText } from './advisory-change-text';
import {
    detailChanges,
    keptChanges,
    leftTheList,
    type AdvisoryChange,
} from './advisory-changes';
import type { AdvisoryDetail } from './advisory-details';

const AT = new Date('2026-12-28T12:00:00Z');
const pkg = { name: 'lodash', version: '4.17.20', ids: ['GHSA-a'] };
const detail = (
    severity: AdvisoryDetail['severity'],
    fixed?: string,
): AdvisoryDetail => ({
    id: 'GHSA-a',
    severity,
    ranges: [
        {
            name: 'lodash',
            events: [{ introduced: '0' }, ...(fixed ? [{ fixed }] : [])],
        },
    ],
});
const about = {
    id: 'GHSA-a',
    name: 'lodash',
    version: '4.17.20',
    at: AT.toISOString(),
};

it('says a severity that went down and a fix that moved, for the version in use', () => {
    const changes = detailChanges(
        [pkg, { name: 'other', version: '1.0.0', ids: [] }],
        [{ before: detail('high', '4.17.21'), now: detail('low', '4.17.22') }],
        AT,
    );
    expect(changes).toEqual([
        { ...about, kind: 'severity', from: 'high', to: 'low' },
        { ...about, kind: 'fix', from: '4.17.21', to: '4.17.22' },
    ]);
    expect(changes.map(advisoryChangeText)).toEqual([
        'Severity went down from High to Low. Read the advisory before you put it off.',
        'The version that fixes it changed from 4.17.21 to 4.17.22. Use 4.17.22 or later.',
    ]);
});

it('stays quiet on a first rating and on an edit that changes nothing here', () => {
    expect(
        detailChanges(
            [pkg],
            [
                {
                    before: detail('unknown', '4.17.21'),
                    now: { ...detail('high', '4.17.21'), summary: 'reworded' },
                },
            ],
            AT,
        ),
    ).toEqual([]);
});

it('finds what left the list only for a version still in use', () => {
    const before = [pkg, { name: 'gone', version: '1.0.0', ids: ['GHSA-b'] }];
    expect(
        leftTheList(before, [{ ...pkg, ids: [] }], new Set()).map((l) => l.id),
    ).toEqual(['GHSA-a']);
    // Upgraded: the advisory left because the team fixed it.
    expect(
        leftTheList(
            before,
            [{ ...pkg, version: '4.17.21', ids: [] }],
            new Set(),
        ),
    ).toEqual([]);
    expect(
        leftTheList(before, [{ ...pkg, ids: [] }], new Set(['GHSA-a'])),
    ).toEqual([]);
});

it('keeps the newest changes of what is installed, for a month', () => {
    const change = (at: string, version = '4.17.20'): AdvisoryChange => ({
        ...about,
        version,
        at,
        kind: 'withdrawn',
    });
    expect(
        keptChanges(
            [
                change('2026-12-01T00:00:00.000Z'),
                change('2026-12-20T00:00:00.000Z'),
                change('2026-10-01T00:00:00.000Z'),
                change('2026-12-20T00:00:00.000Z', '4.0.0'),
            ],
            [pkg],
            AT,
        ).map((c) => c.at),
    ).toEqual(['2026-12-20T00:00:00.000Z', '2026-12-01T00:00:00.000Z']);
});
