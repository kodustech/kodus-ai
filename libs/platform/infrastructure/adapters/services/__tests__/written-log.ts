import type * as Logger from '@libs/core/log/logger';

// The test setup mocks the logger module; these are its real serializers.
const { boundErrorForLog, deepSanitize, extractErrorProps, sanitizeString } =
    jest.requireActual<typeof Logger>('@libs/core/log/logger');

/**
 * What a log line writes for an error, its `err` field and its `error` field,
 * as one string a spec can search for a token or a response body.
 */
export const writtenError = (error: Error): string =>
    JSON.stringify({
        err: deepSanitize(boundErrorForLog(error)),
        error: {
            message: sanitizeString(error.message),
            stack: sanitizeString(error.stack ?? ''),
            ...extractErrorProps(error),
        },
    });
