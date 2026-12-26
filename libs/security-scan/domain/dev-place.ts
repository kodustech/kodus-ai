// Pure path rules, shared by the container checks and the report.

/**
 * Tests, fixtures, examples and docs, in the usual layouts of each language:
 * where a credential-shaped value is most often made up on purpose. One
 * list for the sweep, which keeps real places first, and for the report.
 */
export const SAMPLE_PATH = new RegExp(
    [
        String.raw`(^|/)(tests?|__tests__|__mocks__|mocks?|specs?|e2e|testdata|fixtures?|examples?|samples?)/`,
        String.raw`\.(spec|test|e2e|integration)\.`,
        String.raw`_test\.\w+$`,
        String.raw`(^|/)test_[^/]+\.py$`,
        String.raw`\.example$`,
        String.raw`\.sample$`,
        String.raw`(^|/)[\w-]*benchmarks?/`,
        String.raw`[-_.](samples?|fixtures?)\.\w+$`,
        // Env templates only: a README, a doc page or a Compose file can hold
        // a real key, so they are never a sample by their path.
        String.raw`(^|/)\.env\.(template|example|sample|schema|dist|defaults?)$`,
    ].join('|'),
    'i',
);

/**
 * Development and test places of containers and images: dev Dockerfiles and
 * Compose files, fixtures, test data, benchmarks, end-to-end setups. Narrow
 * on purpose: only explicit suffixes and well-known directories, never a
 * generic docker/ or deploy/ folder.
 */
export const DEV_PATH = new RegExp(
    [
        String.raw`(^|/)(fixtures?|testdata|tests?|__tests__|e2e|[\w-]*e2e|benchmarks?|bench|examples?|samples?|\.devcontainer)/`,
        String.raw`(^|/)Dockerfile(\.[\w-]+)*\.(dev|test|e2e|bench|local)$`,
        String.raw`(^|/)(docker-)?compose\.(dev|test|e2e|bench|local)\.ya?ml$`,
        String.raw`[.-](test|e2e|bench)\.ya?ml$`,
    ].join('|'),
    'i',
);

const COMPOSE_FILE = /(^|\/)(docker-)?compose(\.[\w-]+)?\.ya?ml$/;

/**
 * A place that is for development or tests. A plain Compose file is not:
 * SAMPLE_PATH lists them for credentials, but a production Compose file
 * runs real containers.
 */
export const isDevPlace = (path: string) =>
    DEV_PATH.test(path) || (SAMPLE_PATH.test(path) && !COMPOSE_FILE.test(path));
