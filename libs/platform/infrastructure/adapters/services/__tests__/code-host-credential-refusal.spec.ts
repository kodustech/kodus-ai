import { HttpException, UnauthorizedException } from '@nestjs/common';

import { codeHostCredentialRefusal } from '../code-host-credential-refusal';

const fail = (props: Record<string, unknown>, message = 'host said no') =>
    Object.assign(new Error(message), props);

describe('codeHostCredentialRefusal', () => {
    it.each([
        ['octokit', fail({ status: 401, request: {} }, 'Bad credentials')],
        [
            'bitbucket',
            Object.assign(fail({ status: 401, request: {} }, 'Unauthorized'), {
                name: 'HTTPError',
            }),
        ],
        ['axios', fail({ response: { status: 401 } })],
        ['gitbeaker', fail({ cause: { response: { status: 401 } } })],
        // forgejo.service.ts throwIfForgejoFailed
        [
            'forgejo',
            fail({ status: 401, response: { status: 401, headers: {} } }),
        ],
    ])('reads a 401 from %s as a refused credential', (_client, err) => {
        expect(codeHostCredentialRefusal(err)).toEqual({ status: 401 });
    });

    it('reads a 403 without rate-limit signals as a refused credential', () => {
        expect(
            codeHostCredentialRefusal(
                fail({ status: 403, request: {} }, 'insufficient_scope'),
            ),
        ).toEqual({ status: 403 });
    });

    it.each([
        [
            'primary limit',
            fail({
                status: 403,
                request: {},
                response: {
                    status: 403,
                    headers: { 'x-ratelimit-remaining': '0' },
                },
            }),
        ],
        [
            'secondary limit',
            fail({
                status: 403,
                request: {},
                response: { status: 403, headers: { 'retry-after': '60' } },
            }),
        ],
        [
            'limit named in the message',
            fail(
                { status: 403, request: {} },
                'You have exceeded a secondary rate limit',
            ),
        ],
    ])('does not read a rate-limited 403 (%s) as a refusal', (_case, err) => {
        expect(codeHostCredentialRefusal(err)).toBeUndefined();
    });

    it.each([
        ['404', fail({ status: 404, request: {} })],
        ['429', fail({ status: 429, request: {} })],
        ['500', fail({ response: { status: 500 } })],
        ['a transport failure', fail({ code: 'ECONNRESET', request: {} })],
        ['a plain error', new Error('Unauthorized')],
        ['a Nest exception', new UnauthorizedException()],
        ['nothing', undefined],
    ])('returns undefined for %s', (_case, err) => {
        expect(codeHostCredentialRefusal(err)).toBeUndefined();
    });

    it('finds the host answer down the cause chain', () => {
        const wrapped = new Error('Error fetching commits', {
            cause: fail({ status: 401, request: {} }),
        });

        expect(codeHostCredentialRefusal(wrapped)).toEqual({ status: 401 });
    });

    it('skips a Nest exception that wraps the host answer', () => {
        const wrapped = new HttpException('Unauthorized', 401, {
            cause: fail({ status: 401, request: {} }),
        });

        expect(codeHostCredentialRefusal(wrapped)).toEqual({ status: 401 });
    });
});
