const {
    auditCallGraphEvidence,
    auditCallGraphCases,
    evaluateCallGraphExpectations,
} = require('./callgraph-evidence');

describe('call graph evidence audit', () => {
    const graph = `
<CallGraph>
  <ChangedFunction name="saveBooking" file="src/booking/service.ts" lines="10-30" tested="false" status="modified">
    <Callers count="2" untestedCount="1">
      <Caller name="saveBooking" file="src/booking/service.spec.ts" line="40" confidence="0.85" tier="same-file" />
      <Caller name="createBooking" file="src/booking/controller.ts" line="80" confidence="0.70" tier="import" />
    </Callers>
    <Callees count="1">
      <Callee name="bookingClient.create" file="src/booking/client.ts" signature="create -&gt; Booking" confidence="0.70" tier="import" />
    </Callees>
  </ChangedFunction>
</CallGraph>`;

    it('preserves direct evidence and reports test callers that displace production callers', () => {
        expect(auditCallGraphEvidence(graph)).toEqual({
            available: true,
            changedFunctions: [
                {
                    name: 'saveBooking',
                    file: 'src/booking/service.ts',
                    callers: [
                        {
                            name: 'saveBooking',
                            file: 'src/booking/service.spec.ts',
                            line: 40,
                            confidence: 0.85,
                            isTest: true,
                        },
                        {
                            name: 'createBooking',
                            file: 'src/booking/controller.ts',
                            line: 80,
                            confidence: 0.7,
                            isTest: false,
                        },
                    ],
                    callees: [
                        {
                            name: 'bookingClient.create',
                            file: 'src/booking/client.ts',
                            confidence: 0.7,
                        },
                    ],
                },
            ],
            orderingViolations: [
                {
                    changedFunction: {
                        name: 'saveBooking',
                        file: 'src/booking/service.ts',
                    },
                    firstTestCaller: {
                        name: 'saveBooking',
                        file: 'src/booking/service.spec.ts',
                    },
                    firstProductionCaller: {
                        name: 'createBooking',
                        file: 'src/booking/controller.ts',
                    },
                },
            ],
        });
    });

    it('reports a production caller that follows an interleaved test caller', () => {
        const interleavedGraph = `
<CallGraph>
  <ChangedFunction name="saveBooking" file="src/booking/service.ts">
    <Callers count="3">
      <Caller name="firstProduction" file="src/booking/controller.ts" />
      <Caller name="saveBooking" file="src/booking/service.spec.ts" />
      <Caller name="laterProduction" file="src/booking/fallback.ts" />
    </Callers>
  </ChangedFunction>
</CallGraph>`;

        expect(
            auditCallGraphEvidence(interleavedGraph).orderingViolations,
        ).toEqual([
            {
                changedFunction: {
                    name: 'saveBooking',
                    file: 'src/booking/service.ts',
                },
                firstTestCaller: {
                    name: 'saveBooking',
                    file: 'src/booking/service.spec.ts',
                },
                firstProductionCaller: {
                    name: 'laterProduction',
                    file: 'src/booking/fallback.ts',
                },
            },
        ]);
    });

    it('measures exact required direct dependencies from a private expectation manifest', () => {
        expect(
            evaluateCallGraphExpectations(
                graph,
                {
                    version: 1,
                    cases: {
                        'booking-client-miss': {
                            required: [
                                {
                                    source: {
                                        name: 'saveBooking',
                                        file: 'src/booking/service.ts',
                                    },
                                    relation: 'callee',
                                    target: {
                                        name: 'bookingClient.create',
                                        file: 'src/booking/client.ts',
                                    },
                                },
                            ],
                        },
                    },
                },
                'booking-client-miss',
            ),
        ).toEqual({
            available: true,
            required: 1,
            matched: 1,
            missing: [],
            orderingViolations: [
                expect.objectContaining({
                    changedFunction: {
                        name: 'saveBooking',
                        file: 'src/booking/service.ts',
                    },
                }),
            ],
        });
    });

    it('reports missing direct evidence without treating it as a passing treatment', () => {
        const result = evaluateCallGraphExpectations(
            graph,
            {
                version: 1,
                cases: {
                    'booking-config-miss': {
                        required: [
                            {
                                source: {
                                    name: 'saveBooking',
                                    file: 'src/booking/service.ts',
                                },
                                relation: 'callee',
                                target: {
                                    name: 'getBookingTimeout',
                                    file: 'src/config/booking.ts',
                                },
                            },
                        ],
                    },
                },
            },
            'booking-config-miss',
        );

        expect(result.matched).toBe(0);
        expect(result.missing).toEqual([
            expect.objectContaining({
                relation: 'callee',
                target: {
                    name: 'getBookingTimeout',
                    file: 'src/config/booking.ts',
                },
            }),
        ]);
    });

    it('rejects malformed manifests before a model run', () => {
        expect(() =>
            evaluateCallGraphExpectations(
                graph,
                { version: 1, cases: [] },
                'case-a',
            ),
        ).toThrow('call graph expectation manifest cases must be an object');
    });

    it('summarizes captured coverage for selected cases before the agent runs', () => {
        expect(
            auditCallGraphCases(
                [
                    {
                        vars: {
                            caseId: 'booking-client-miss',
                            callGraph: graph,
                        },
                    },
                    {
                        vars: {
                            caseId: 'booking-config-miss',
                        },
                    },
                ],
                {
                    version: 1,
                    cases: {
                        'booking-client-miss': {
                            required: [
                                {
                                    source: {
                                        name: 'saveBooking',
                                        file: 'src/booking/service.ts',
                                    },
                                    relation: 'callee',
                                    target: {
                                        name: 'bookingClient.create',
                                        file: 'src/booking/client.ts',
                                    },
                                },
                            ],
                        },
                        'booking-config-miss': {
                            required: [
                                {
                                    source: {
                                        name: 'saveBooking',
                                        file: 'src/booking/service.ts',
                                    },
                                    relation: 'callee',
                                    target: {
                                        name: 'getBookingTimeout',
                                        file: 'src/config/booking.ts',
                                    },
                                },
                            ],
                        },
                    },
                },
            ),
        ).toEqual({
            cases: 2,
            availableCases: 1,
            unavailableCases: 1,
            required: 2,
            matched: 1,
            missing: 1,
            orderingViolations: 1,
            rows: [
                expect.objectContaining({
                    caseId: 'booking-client-miss',
                    available: true,
                    required: 1,
                    matched: 1,
                }),
                expect.objectContaining({
                    caseId: 'booking-config-miss',
                    available: false,
                    required: 1,
                    matched: 0,
                }),
            ],
        });
    });
    it.each([
        ['pkg/svc/svc_test.go', true],
        ['app/test_orders.py', true],
        ['app/orders_test.py', true],
        ['integration/tests/flow.go', true],
        ['pkg/svc/svc.go', false],
        ['app/contest.py', false],
        ['users/tests.py', true],
        ['MyApp.Tests/SaveTests.cs', true],
        ['MyAppTests/SaveTests.swift', true],
        ['MyApp/Tester.cs', false],
    ])('labels %s as a test caller: %s', (file, isTest) => {
        const audit = auditCallGraphEvidence(`<CallGraph>
  <ChangedFunction name="Save" file="pkg/svc/svc.go" lines="1-9" tested="true" status="modified">
    <Callers count="1" untestedCount="0">
      <Caller name="Caller" file="${file}" line="3" confidence="0.90" tier="same" />
    </Callers>
  </ChangedFunction>
</CallGraph>`);

        expect(audit.changedFunctions[0].callers[0].isTest).toBe(isTest);
    });

    it.each([
        ['users/models.py', 'test_save_unit', true],
        ['users/models.py', 'UserTests.test_save', true],
        ['pkg/svc/helpers.go', 'TestSave', false],
        ['pkg/api/client.go', '(*Client).TestConnection', false],
        ['users/models.py', 'contest_save', false],
        ['pkg/svc/helpers.go', 'Testify', false],
        ['src/save.ts', 'test_save', false],
    ])(
        'labels caller %s:%s as a test by its name: %s',
        (file, name, isTest) => {
            const audit = auditCallGraphEvidence(`<CallGraph>
  <ChangedFunction name="save" file="users/models.py" lines="1-9" tested="true" status="modified">
    <Callers count="1" untestedCount="0">
      <Caller name="${name}" file="${file}" line="3" confidence="0.90" tier="same" />
    </Callers>
  </ChangedFunction>
</CallGraph>`);

            expect(audit.changedFunctions[0].callers[0].isTest).toBe(isTest);
        },
    );

    it('labels every caller from a Python file that holds a test_ caller as a test', () => {
        // kodus-graph ranks the whole file in the test bucket, so get_records
        // after test_connection is not a production caller out of order.
        const graph = `<CallGraph>
  <ChangedFunction name="get_conn" file="hooks/base.py">
    <Callers count="3">
      <Caller name="SqlOperator.execute" file="operators/sql.py" line="4" />
      <Caller name="BaseHook.test_connection" file="hooks/base.py" line="7" />
      <Caller name="BaseHook.get_records" file="hooks/base.py" line="9" />
    </Callers>
  </ChangedFunction>
</CallGraph>`;

        const audit = auditCallGraphEvidence(graph);

        expect(audit.changedFunctions[0].callers.map((c) => c.isTest)).toEqual([
            false,
            true,
            true,
        ]);
        expect(audit.orderingViolations).toEqual([]);
    });

    it('does not take a Go production method named Test* for a test', () => {
        const graph = `<CallGraph>
  <ChangedFunction name="(*Client).Do" file="pkg/api/client.go">
    <Callers count="2">
      <Caller name="(*Client).TestConnection" file="pkg/api/client.go" line="4" />
      <Caller name="(*Server).ServeHTTP" file="pkg/api/server.go" line="9" />
    </Callers>
  </ChangedFunction>
</CallGraph>`;

        expect(auditCallGraphEvidence(graph).orderingViolations).toEqual([]);
    });

    it('still reports a test caller ranked ahead of a production caller', () => {
        const graph = `<CallGraph>
  <ChangedFunction name="save" file="users/models.py">
    <Callers count="2">
      <Caller name="test_save" file="tests/test_api.py" line="7" />
      <Caller name="handle" file="users/views.py" line="4" />
    </Callers>
  </ChangedFunction>
</CallGraph>`;

        expect(auditCallGraphEvidence(graph).orderingViolations).toEqual([
            {
                changedFunction: { name: 'save', file: 'users/models.py' },
                firstTestCaller: expect.objectContaining({
                    name: 'test_save',
                    file: 'tests/test_api.py',
                }),
                firstProductionCaller: expect.objectContaining({
                    name: 'handle',
                    file: 'users/views.py',
                }),
            },
        ]);
    });

    it('reports no ordering violation when Django test callers rank last', () => {
        const graph = `<CallGraph>
  <ChangedFunction name="save" file="users/models.py">
    <Callers count="3">
      <Caller name="handle" file="users/views.py" line="4" />
      <Caller name="test_save_integration" file="tests/test_api.py" line="7" />
      <Caller name="test_save_unit" file="users/tests.py" line="9" />
    </Callers>
  </ChangedFunction>
</CallGraph>`;

        expect(auditCallGraphEvidence(graph).orderingViolations).toEqual([]);
    });

    it('matches a relation held by a later overload with the same name and file', () => {
        const overloads = `<CallGraph>
  <ChangedFunction name="Repo.save" file="src/Repo.java" lines="10-20" tested="false" status="modified">
    <Callees count="1">
      <Callee name="validate" file="src/Rules.java" signature="validate()" confidence="0.90" tier="import" />
    </Callees>
  </ChangedFunction>
  <ChangedFunction name="Repo.save" file="src/Repo.java" lines="30-40" tested="false" status="modified">
    <Callees count="1">
      <Callee name="audit" file="src/Audit.java" signature="audit()" confidence="0.90" tier="import" />
    </Callees>
  </ChangedFunction>
</CallGraph>`;

        const result = evaluateCallGraphExpectations(
            overloads,
            {
                version: 1,
                cases: {
                    overload: {
                        required: [
                            {
                                source: {
                                    name: 'Repo.save',
                                    file: 'src/Repo.java',
                                },
                                relation: 'callee',
                                target: {
                                    name: 'audit',
                                    file: 'src/Audit.java',
                                },
                            },
                        ],
                    },
                },
            },
            'overload',
        );

        expect(result.matched).toBe(1);
        expect(result.missing).toEqual([]);
    });
});
