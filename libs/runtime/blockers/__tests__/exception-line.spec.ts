import { firstExceptionLine, tailKeepingException } from '../exception-line';

// dev 2026-12-16: an app that crashed at boot showed only the end of its stack; the `Error:` line had scrolled out.

const frames = (n: number) => Array.from({ length: n }, (_, i) => `    at Object.<anonymous> (/app/node_modules/webpack/lib/x${i}.js:1:1)`);

describe('firstExceptionLine', () => {
    it.each([
        ['Error: Cannot find module ./config'],
        ['TypeError: Cannot read properties of undefined'],
        ['Uncaught ReferenceError: window is not defined'],
        ['Module not found: Error: Can\'t resolve "./x"'],
        ['java.lang.IllegalStateException: no bean'],
        ['panic: runtime error: index out of range'],
        ['fatal error: all goroutines are asleep - deadlock!'],
        ["thread 'main' panicked at src/main.rs:3:5"],
        ['api-1  | Error [ERR_MODULE_NOT_FOUND]: Cannot find package'],
    ])('finds %s', (line) => {
        expect(firstExceptionLine(['starting', line, ...frames(3)])).toBe(1);
    });

    it("takes a Python traceback's exception line, after its frames", () => {
        const lines = ['boot', 'Traceback (most recent call last):', '  File "/app/main.py", line 3, in <module>', '    import nope', 'ModuleNotFoundError: No module named nope', 'exit'];
        expect(firstExceptionLine(lines)).toBe(4);
        const custom = ['Traceback (most recent call last):', '  File "/app/x.py", line 1', 'django.core.exceptions.ImproperlyConfigured: SECRET_KEY must not be empty'];
        expect(firstExceptionLine(custom)).toBe(2);
    });

    it('finds none in ordinary output, and the first of several', () => {
        expect(firstExceptionLine(['npm error code 1', 'ERROR: failed to solve', 'no errors: 0 found'])).toBe(-1);
        expect(firstExceptionLine(['Error: first', 'TypeError: second'])).toBe(0);
    });
});

describe('tailKeepingException', () => {
    it('puts the first exception line before the tail when it scrolled out of it', () => {
        const lines = ['> webpack', 'Error: Cannot find module ./config', ...frames(60)];
        const out = tailKeepingException(lines, 20);
        expect(out).toHaveLength(20);
        expect(out[0]).toBe('Error: Cannot find module ./config');
        expect(out.at(-1)).toBe(lines.at(-1));
    });

    it('is the plain tail when the exception is in it, or there is none', () => {
        const lines = [...frames(30), 'Error: late'];
        expect(tailKeepingException(lines, 5)).toEqual(lines.slice(-5));
        expect(tailKeepingException(frames(30), 5)).toEqual(frames(30).slice(-5));
        expect(tailKeepingException(['a'], 5)).toEqual(['a']);
    });
});

describe('a log of indented tracebacks that never reach their exception line', () => {
    it('is read once, not once per traceback', () => {
        const lines = Array.from({ length: 20_000 }, () => ['  Traceback (most recent call last):', '  frame']).flat();
        const start = Date.now();
        expect(firstExceptionLine(lines)).toBe(-1);
        expect(Date.now() - start).toBeLessThan(2_000);
    });
});
