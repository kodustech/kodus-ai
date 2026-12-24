import { declinedCauseCounts, rejectedKindCounts } from '../application/use-cases/test-planner.use-case';

describe('the planner round log line', () => {
    it('counts the declined causes', () => {
        expect(declinedCauseCounts([{ cause: 'needs_login' }, { cause: 'needs_login' }, { cause: 'other' }])).toEqual({ needs_login: 2, other: 1 });
        expect(declinedCauseCounts([])).toEqual({});
    });

    it('counts refusals by closed kind', () => {
        expect(
            rejectedKindCounts([
                'probe p1: GET /orders does not call the changed function of src/orders.ts; test it through a route that does: GET /orders/:id',
                'probe p2: GET /orders does not call the changed function of src/orders.ts; test it through a route that does: GET /orders/:id',
                "probe p3: expects 401, a refusal before the handler; send the credential the route expects (see the environment notes) and expect the handler's answer",
                'probe p4: role "admin" is not declared in the recipe (it declares none); use one of the roles you were told, or none',
                'probe p5: duplicate id',
                'probe p6: given[0]: a nonempty body requires one explicit nonempty Content-Type header',
                'probe p7: a browser probe starts with goto',
                'test t1: entry point is not one of the diff',
                'spec.path: Invalid input',
                'invalid probe',
                'something new',
            ]),
        ).toEqual({ route_misses_change: 2, expects_refusal: 1, undeclared_role: 1, duplicate_id: 1, invalid_given: 1, invalid_browser: 1, test_entry_not_in_diff: 1, schema: 2, other: 1 });
        expect(rejectedKindCounts([])).toEqual({});
    });

    it('counts the round header and the plan problems as their own kinds, never as schema refusals', () => {
        expect(
            rejectedKindCounts([
                'plan: the checks refused 2 submission(s); the last one stands',
                'unmapped:src/orders/service.ts: no probe tests it and it is not in cannotProve',
                'GET /orders/:id: no probe tests it and it is not in cannotProve',
                'probe p1: its entryPoint is not one of the diff; name one of entryPoints, or a route ("GET /path") with "via" set to one of unmappedFiles',
            ]),
        ).toEqual({ refused_submissions: 1, not_probed_or_declined: 2, entry_not_in_diff: 1 });
    });

    it('never logs a value the plan carried', () => {
        const values = ['tenant-acme', '/internal/billing/export', 'billing-admin', 'svc-ledger:8443', 'p-secret-id'];
        const logged = JSON.stringify(
            rejectedKindCounts([
                `probe p-secret-id: GET ${values[1]} does not call the changed function of src/a.ts; test it through a route that does: GET /x`,
                `probe p-secret-id: role "${values[2]}" is not declared in the recipe (declared: ${values[0]}); use one of the roles you were told, or none`,
                `probe p-secret-id: browser target ${values[3]} is not one of the http targets (none); use one of them, or none for the first`,
                `spec.headers.X-Tenant: expected "${values[0]}"`,
            ]),
        );
        for (const v of values) expect(logged).not.toContain(v);
    });
});
