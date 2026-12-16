import { StepDispatcher } from './step-dispatcher';

// awaitResult is private; the timer it arms is the behaviour under test, so a bare dispatcher and a stub connection do.
describe('StepDispatcher step wait bound', () => {
    const MAX = 6 * 60 * 60_000;
    let setTimeoutSpy: jest.SpyInstance;

    const delayFor = (waitMs: number) => {
        const dispatcher = Object.create(StepDispatcher.prototype) as any;
        dispatcher.connections = { send: () => true };
        const conn = { steps: new Map(), stepFrames: new Map() };
        void dispatcher.awaitResult(conn, 'claim', 'step', { id: 'frame' }, waitMs);
        const call = setTimeoutSpy.mock.calls.at(-1)!;
        clearTimeout(conn.steps.get('step').timer);
        return call[1] as number;
    };

    beforeEach(() => {
        setTimeoutSpy = jest.spyOn(global, 'setTimeout');
    });
    afterEach(() => setTimeoutSpy.mockRestore());

    it.each([
        ['an ordinary wait', 5_000, 5_000],
        ['zero', 0, 0],
        ['a negative one fires at once', -1, 0],
        ['negative infinity fires at once', -Infinity, 0],
        ['a huge one takes the ceiling', 2 ** 40, MAX],
        ['infinity takes the ceiling', Infinity, MAX],
        ['NaN takes the ceiling', NaN, MAX],
    ])('%s', (_name, waitMs, expected) => {
        expect(delayFor(waitMs)).toBe(expected);
    });
});
