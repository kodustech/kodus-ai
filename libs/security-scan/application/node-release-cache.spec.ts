import { readNodeReleases } from './advisory-monitor';

afterEach(() => jest.useRealTimers());

it('reads Node’s public release files once an hour, and again after a failure', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-26T10:00:00Z') });
    const signal = new AbortController().signal;
    const failing = jest
        .fn()
        .mockResolvedValue(new Response('', { status: 503 }));
    await expect(readNodeReleases(signal, failing)).rejects.toThrow(
        'Node releases unavailable',
    );
    const request = jest.fn(async (url: string | URL | Request) =>
        Response.json(
            String(url).includes('schedule')
                ? { v24: { end: '2028-04-30' } }
                : [{ version: 'v24.3.0', security: true }],
        ),
    );
    const first = await readNodeReleases(signal, request);
    await readNodeReleases(signal, request);
    expect(first.index).toEqual([{ version: 'v24.3.0', security: true }]);
    expect(request.mock.calls.map((c) => String(c[0]))).toEqual([
        'https://nodejs.org/dist/index.json',
        'https://raw.githubusercontent.com/nodejs/Release/main/schedule.json',
    ]);
    jest.advanceTimersByTime(3_600_000);
    await readNodeReleases(signal, request);
    expect(request).toHaveBeenCalledTimes(2);
    // Past the hour both files are asked for again.
    jest.advanceTimersByTime(1);
    await readNodeReleases(signal, request);
    expect(request).toHaveBeenCalledTimes(4);
});
