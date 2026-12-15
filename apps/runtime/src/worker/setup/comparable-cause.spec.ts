import { comparableCause } from './comparable-cause';

/** Two boots that failed the same way: the lines differ only in what the logger adds per boot. */
const SAME: Array<[string, string, string]> = [
    ['pino JSON', `{"level":50,"time":1765450000123,"pid":17,"hostname":"3f9a2c1b7d4e","msg":"Error: Cannot find module '/app/dist/main.js'"}`, `{"level":50,"time":1765450099456,"pid":23,"hostname":"8b1e0d5c2a9f","msg":"Error: Cannot find module '/app/dist/main.js'"}`],
    ['winston JSON', `{"level":"error","message":"Error: connect ECONNREFUSED 127.0.0.1:5432","timestamp":"2026-12-11T13:00:00.123Z"}`, `{"level":"error","message":"Error: connect ECONNREFUSED 127.0.0.1:5432","timestamp":"2026-12-11T13:04:12.871Z"}`],
    ['zap JSON (epoch float)', `{"level":"error","ts":1765450000.1234,"caller":"main.go:42","msg":"Error: missing DATABASE_URL"}`, `{"level":"error","ts":1765450252.8711,"caller":"main.go:42","msg":"Error: missing DATABASE_URL"}`],
    ['bunyan JSON', `{"name":"api","hostname":"web-1","pid":1,"level":50,"msg":"Error: boom","time":"2026-12-11T13:00:00.123Z","v":0}`, `{"name":"api","hostname":"web-2","pid":1,"level":50,"msg":"Error: boom","time":"2026-12-11T13:04:12.871Z","v":0}`],
    ['logrus text', `time="2026-12-11T13:00:00Z" level=error msg="Error: DATABASE_URL is not set"`, `time="2026-12-11T13:04:00Z" level=error msg="Error: DATABASE_URL is not set"`],
    ['bracketed ISO', `[2026-12-11T13:00:00.123Z] Error: DATABASE_URL is not set`, `[2026-12-11T13:04:12.871Z] Error: DATABASE_URL is not set`],
    ['leading ISO with an offset', `2026-12-11T13:00:00+00:00 Error: boom`, `2026-12-11T13:04:12+00:00 Error: boom`],
    ['ISO in the middle', `api | Error: boom at 2026-12-11T13:00:00Z`, `api | Error: boom at 2026-12-11T13:04:12Z`],
    ['Python asctime', `2026-12-11 13:00:00,123 ERROR app: RuntimeError: DATABASE_URL is not set`, `2026-12-11 13:04:12,871 ERROR app: RuntimeError: DATABASE_URL is not set`],
    ["Go's log", `2026/12/11 13:00:00 Error: dial tcp 127.0.0.1:5432: connect: connection refused`, `2026/12/11 13:04:12 Error: dial tcp 127.0.0.1:5432: connect: connection refused`],
    ["Go's log with microseconds", `2026/12/11 13:00:00.123456 Error: dial tcp 127.0.0.1:5432: connect: connection refused`, `2026/12/11 13:04:12.871002 Error: dial tcp 127.0.0.1:5432: connect: connection refused`],
    ['syslog', `Dec 11 13:00:00 web app[1]: Error: DATABASE_URL is not set`, `Dec 11 13:04:12 web app[1]: Error: DATABASE_URL is not set`],
    ['Spring Boot', `2026-12-11 13:00:00.123 ERROR 1 --- [main] o.s.boot.SpringApplication : Application run failed: java.lang.IllegalStateException: no datasource`, `2026-12-11 13:04:12.871 ERROR 1 --- [main] o.s.boot.SpringApplication : Application run failed: java.lang.IllegalStateException: no datasource`],
    ['Rails logger', `E, [2026-12-11T13:00:00.123456 #1234] ERROR -- : PG::ConnectionBad: could not connect to server`, `E, [2026-12-11T13:04:12.871002 #5678] ERROR -- : PG::ConnectionBad: could not connect to server`],
    ['a request UUID', `Error: request 3f9a2c1b-7d4e-4a1b-9c2d-1e2f3a4b5c6d failed: DATABASE_URL is not set`, `Error: request 8b1e0d5c-2a9f-4c3d-8e7f-6a5b4c3d2e1f failed: DATABASE_URL is not set`],
    ['a container id', `Error: container 3f9a2c1b7d4e exited: no such file`, `Error: container 8b1e0d5c2a9f exited: no such file`],
];

/** Two different failures: the difference is the short number or the word a repair changed. */
const DIFFERENT: Array<[string, string, string]> = [
    ['exit codes', 'error Command failed with exit code 137.', 'error Command failed with exit code 1.'],
    ['Python versions', "ERROR: Package 'app' requires a different Python: 3.8.18 not in '>=3.10'", "ERROR: Package 'app' requires a different Python: 3.9.19 not in '>=3.10'"],
    ['engine versions', 'error app@1.0.0: The engine "node" is incompatible with this module. Expected version ">=20". Got "16.20.2"', 'error app@1.0.0: The engine "node" is incompatible with this module. Expected version ">=20". Got "18.19.0"'],
    ['ports', 'Error: connect ECONNREFUSED 127.0.0.1:5432', 'Error: connect ECONNREFUSED 127.0.0.1:3306'],
    ['modules', "Error: Cannot find module 'typescript'", "Error: Cannot find module 'vite'"],
    ['TypeScript codes', "error TS2307: Cannot find module './a'", "error TS2322: Cannot find module './a'"],
    ['stack line and column', 'TypeError: x is undefined at src/main.ts:12:5', 'TypeError: x is undefined at src/main.ts:40:5'],
    ['durations', 'Error: timed out after 30s', 'Error: timed out after 60s'],
    ['a dotted version with a time-like look', 'Error: requires glibc 2.31', 'Error: requires glibc 2.35'],
    ['HTTP statuses', 'Error: GET /health answered 404', 'Error: GET /health answered 500'],
    ['the same time, different errors', `[2026-12-11T13:00:00Z] Error: DATABASE_URL is not set`, `[2026-12-11T13:00:00Z] Error: REDIS_URL is not set`],
];

describe('comparableCause', () => {
    it.each(SAME)('%s: the same failure compares equal', (_label, a, b) => {
        expect(comparableCause(a)).toBe(comparableCause(b));
    });

    it.each(DIFFERENT)('%s: different failures still differ', (_label, a, b) => {
        expect(comparableCause(a)).not.toBe(comparableCause(b));
    });

    it('keeps no cause as no cause', () => {
        expect(comparableCause(undefined)).toBeUndefined();
    });
});
