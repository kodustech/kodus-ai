import { buildOperationCatalog } from './operation-catalog';
import {
    fieldsOf,
    InvalidOperationInput,
    toOperationRequest,
} from './operation-request';
import { documentFixture } from './operations.fixture';

const [read, change] = buildOperationCatalog(documentFixture);

describe('toOperationRequest', () => {
    it('builds the whole call', () => {
        expect(
            toOperationRequest(read, {
                query: { teamId: 't 1', status: ['a', 'b'] },
            }),
        ).toEqual({
            operationId: read.id,
            method: 'GET',
            url: '/pull-requests/executions?teamId=t+1&status=a&status=b',
        });
        expect(
            toOperationRequest(change, {
                path: { ruleId: 'r1' },
                body: { title: 'x' },
            }),
        ).toMatchObject({ url: '/kody-rules/r1', body: { title: 'x' } });
    });

    it('cannot be steered to another route through a path value', () => {
        const body = { title: 'x' };
        expect(
            toOperationRequest(change, {
                path: { ruleId: '../auth/login?x=1#y' },
                body,
            }).url,
        ).toBe('/kody-rules/..%2Fauth%2Flogin%3Fx%3D1%23y');
        expect(() =>
            toOperationRequest(change, { path: { ruleId: '..' }, body }),
        ).toThrow(InvalidOperationInput);
    });

    it.each([
        [read, {}, /Missing query.teamId/],
        [read, { query: { teamId: 't', other: 1 } }, /query.other/],
        [read, { query: { teamId: 't' }, body: { a: 1 } }, /takes no body/],
        [change, { path: { ruleId: 'r' } }, /Missing body/],
    ])(
        'says what is wrong with the input (%#)',
        (operation, input, message) => {
            expect(() => toOperationRequest(operation, input)).toThrow(message);
        },
    );
});

describe('fieldsOf', () => {
    it('gives back everything the call carries', () => {
        const query = { teamId: 't 1', status: ['a', 'b'] };
        expect(fieldsOf(read, toOperationRequest(read, { query }))).toEqual([
            { name: 'teamId', value: 't 1' },
            { name: 'status', value: ['a', 'b'] },
        ]);
        const path = { ruleId: 'a/b' };
        const body = { title: 'x' };
        expect(
            fieldsOf(change, toOperationRequest(change, { path, body })),
        ).toEqual([
            { name: 'ruleId', value: 'a/b' },
            { name: 'title', value: 'x' },
        ]);
    });
});
