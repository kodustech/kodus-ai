import { AddressInfo } from 'net';
import * as http from 'http';

import { BadRequestException, HttpException } from '@nestjs/common';
import axios, { CreateAxiosDefaults } from 'axios';

import { encrypt } from '@libs/common/utils/crypto';
import { CreateAuthIntegrationStatus } from '@libs/core/domain/enums';

import { AzureReposRequestHelper } from '../azureRepos/azure-repos-request-helper';
import { AzureReposService } from '../azureRepos/azureRepos.service';
import { BitbucketCloudService } from '../bitbucket/bitbucket-cloud.service';
import { ForgejoService } from '../forgejo.service';
import { GithubService } from '../github/github.service';

import { writtenError } from './written-log';

// Self-hosted: a git server on the operator's network (here, the test
// server on 127.0.0.1) is allowed by the address guard.
jest.mock('@libs/ee/configs/environment', () => ({
    environment: { API_CLOUD_MODE: false },
}));

// Bitbucket Cloud's address is fixed: the real client, pointed at the server.
let mockBitbucketBaseUrl = '';
jest.mock('bitbucket', () => {
    const actual = jest.requireActual('bitbucket');
    return {
        ...actual,
        Bitbucket: function (options: Record<string, unknown>) {
            return new actual.Bitbucket({
                ...options,
                baseUrl: mockBitbucketBaseUrl,
                notice: false,
            });
        },
    };
});

/**
 * Forgejo and Azure links through their real HTTP clients, against a local
 * server: only the network is stubbed. Both clients once reported a host
 * refusal as "no repositories", which mocks of the permission check hid.
 */
const TOKEN = 'secret-token-value';
const ORG = { organizationId: 'org-1', teamId: 't1' };

/** A JSON answer, or with `contentType` the body sent as it is. */
type Reply = {
    status: number;
    body: unknown;
    contentType?: string;
    headers?: Record<string, string>;
};
/** A reply, one picked from the request, or `drop`: the socket is destroyed. */
type Answer = Reply | 'drop' | ((req: http.IncomingMessage) => Reply);
let answers: Record<string, Answer> = {};
let base = '';
let server: http.Server;

beforeAll(async () => {
    server = http.createServer((req, res) => {
        const path = (req.url ?? '').split('?')[0];
        // Own keys only: a path like /constructor must not reach a prototype method.
        const found = Object.hasOwn(answers, path) ? answers[path] : undefined;
        if (found === 'drop') {
            req.socket.destroy();
            return;
        }
        const answer = (typeof found === 'function' ? found(req) : found) ?? {
            status: 404,
            body: { message: 'not found' },
        };
        res.writeHead(answer.status, {
            'content-type': answer.contentType ?? 'application/json',
            ...answer.headers,
        });
        res.end(
            answer.contentType
                ? String(answer.body)
                : JSON.stringify(answer.body),
        );
    });
    await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
    );
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
});

afterEach(() => {
    answers = {};
    jest.restoreAllMocks();
});

/** A port nothing listens on: the connection is refused. */
const closedPort = async () => {
    const probe = http.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    return `http://127.0.0.1:${port}`;
};

const logger = () => ({
    error: jest.fn(),
    warn: jest.fn(),
    log: jest.fn(),
    debug: jest.fn(),
});

describe('Forgejo link, through the real Forgejo client', () => {
    const forgejo = () => {
        const svc: any = Object.create(ForgejoService.prototype);
        svc.logger = logger();
        svc.integrationService = {
            connectionToUpdate: jest.fn().mockResolvedValue(null),
        };
        return svc;
    };
    const link = (svc: any, host = base) =>
        svc
            .createAuthIntegration({
                token: TOKEN,
                host,
                organizationAndTeamData: ORG,
            })
            .catch((e: unknown) => e);
    const metadata = () => ({ organizationAndTeamData: ORG, host: base });

    it('refuses in words a token the host does not accept', async () => {
        answers['/api/v1/user/repos'] = {
            status: 401,
            body: { message: 'token is required' },
        };
        const svc = forgejo();

        const thrown = await link(svc);

        const words =
            'Forgejo did not accept the credentials (401). Check the token and try again.';
        expect(thrown).toBeInstanceOf(BadRequestException);
        expect((thrown as HttpException).message).toBe(words);
        expect(svc.logger.error).not.toHaveBeenCalled();
        expect(svc.logger.warn.mock.calls).toEqual([
            [
                {
                    message: 'Forgejo integration refused',
                    context: 'ForgejoService',
                    error: (thrown as HttpException).cause,
                    metadata: {
                        ...metadata(),
                        hostStatus: 401,
                        hostRequest: `GET ${base}/api/v1/user/repos`,
                        reason: words,
                    },
                },
            ],
        ]);
        // The host's answer is logged, without the token it was sent.
        const line = writtenError(svc.logger.warn.mock.calls[0][0].error);
        expect(JSON.parse(line).error.status).toBe(401);
        expect(line).not.toContain(TOKEN);
        expect(
            JSON.stringify(svc.logger.warn.mock.calls[0][0].metadata),
        ).not.toContain(TOKEN);
    });

    it('refuses in words a host that refuses the connection', async () => {
        const host = await closedPort();
        const svc = forgejo();

        const thrown = await link(svc, host);

        expect(thrown).toBeInstanceOf(BadRequestException);
        expect((thrown as HttpException).message).toBe(
            'Kodus could not reach the Forgejo host (ECONNREFUSED). Check the URL and that the host is reachable from Kodus.',
        );
    });

    it('leaves a host fault to the exception filter, logged once with the original', async () => {
        answers['/api/v1/user/repos'] = {
            status: 500,
            body: { message: 'boom' },
        };
        const svc = forgejo();

        const thrown = await link(svc);

        expect(axios.isAxiosError(thrown)).toBe(true);
        expect(svc.logger.warn).not.toHaveBeenCalled();
        expect(svc.logger.error.mock.calls).toEqual([
            [
                {
                    message: 'Failed to create Forgejo integration',
                    context: 'ForgejoService',
                    error: thrown,
                    metadata: {
                        ...metadata(),
                        hostStatus: 500,
                        hostRequest: `GET ${base}/api/v1/user/repos`,
                    },
                },
            ],
        ]);
    });

    const notAList =
        'Forgejo did not answer with a repository list. Check that the URL points at the Forgejo server itself, not a sign-in page in front of it.';
    const signInPage = {
        status: 200,
        body: '<html>Sign in</html>',
        contentType: 'text/html',
    };

    it.each([
        ['a sign-in page', { '/api/v1/user/repos': signInPage }],
        [
            'an empty body',
            {
                '/api/v1/user/repos': {
                    status: 200,
                    body: '',
                    contentType: 'application/json',
                },
            },
        ],
        [
            'a sign-in page for the organizations',
            {
                '/api/v1/user/repos': { status: 200, body: [] },
                '/api/v1/user/orgs': signInPage,
            },
        ],
        [
            "a sign-in page for an organization's repositories",
            {
                '/api/v1/user/repos': { status: 200, body: [] },
                '/api/v1/user/orgs': { status: 200, body: [{ name: 'acme' }] },
                '/api/v1/orgs/acme/repos': signInPage,
            },
        ],
    ])(
        'refuses in words a 200 with %s instead of a list, not as success or NO_REPOSITORIES',
        async (_case, hostAnswers: Record<string, Answer>) => {
            answers = hostAnswers;
            const svc = forgejo();

            const thrown = await link(svc);

            expect(thrown).toBeInstanceOf(BadRequestException);
            expect((thrown as HttpException).message).toBe(notAList);
            expect(svc.logger.error).not.toHaveBeenCalled();
            expect(svc.logger.warn.mock.calls).toEqual([
                [
                    {
                        message: 'Forgejo integration refused',
                        context: 'ForgejoService',
                        metadata: { ...metadata(), reason: notAList },
                    },
                ],
            ]);
        },
    );

    it('still reports an account with no repositories as NO_REPOSITORIES', async () => {
        answers['/api/v1/user/repos'] = { status: 200, body: [] };
        answers['/api/v1/user/orgs'] = { status: 200, body: [] };
        const svc = forgejo();

        const result = await link(svc);

        expect(result).toEqual({
            success: false,
            status: CreateAuthIntegrationStatus.NO_REPOSITORIES,
        });
        expect(svc.logger.error).not.toHaveBeenCalled();
        expect(svc.logger.warn).not.toHaveBeenCalled();
    });
});

describe('Azure Repos link, through the real request helper', () => {
    const AZURE_ORG = 'acme';
    const azure = () => {
        // Azure's base URL is fixed to dev.azure.com: point the real axios
        // instance at the test server instead.
        const create = axios.create.bind(axios);
        jest.spyOn(axios, 'create').mockImplementation(
            (config?: CreateAxiosDefaults) =>
                create({
                    ...config,
                    baseURL: config?.baseURL?.replace(
                        /^https:\/\/(vssps\.)?dev\.azure\.com/,
                        base,
                    ),
                }),
        );
        const svc: any = Object.create(AzureReposService.prototype);
        svc.logger = logger();
        svc.azureReposRequestHelper = new AzureReposRequestHelper();
        svc.integrationService = {
            connectionToUpdate: jest.fn().mockResolvedValue(null),
        };
        return svc;
    };
    const link = (svc: any) =>
        svc
            .createAuthIntegration({
                authMode: 'token',
                token: TOKEN,
                orgUrl: `https://dev.azure.com/${AZURE_ORG}`,
                orgName: AZURE_ORG,
                organizationAndTeamData: ORG,
            })
            .catch((e: unknown) => e);
    const metadata = {
        organizationAndTeamData: ORG,
        orgUrl: `https://dev.azure.com/${AZURE_ORG}`,
    };

    /**
     * How Azure DevOps answers a token it refuses: a redirect to the
     * Microsoft sign-in page, unless the request asks for a 401 with
     * `X-TFS-FedAuthRedirect: Suppress` (checked against dev.azure.com).
     */
    const refusesLikeAzure = (req: http.IncomingMessage): Reply =>
        req.headers['x-tfs-fedauthredirect'] === 'Suppress'
            ? {
                  status: 401,
                  body: { message: 'TF400813: The user is not authorized.' },
              }
            : {
                  status: 302,
                  body: '',
                  contentType: 'text/html',
                  headers: { location: `${base}/_signin` },
              };
    const signInPage: Reply = {
        status: 200,
        body: '<html>Sign in to your account</html>',
        contentType: 'text/html',
    };

    it('refuses in words a token Azure DevOps does not accept, the way Azure DevOps answers it', async () => {
        answers[`/${AZURE_ORG}/_apis/projects`] = refusesLikeAzure;
        answers['/_signin'] = signInPage;
        const svc = azure();

        const thrown = await link(svc);

        const words =
            'Azure Repos did not accept the credentials (401). Check the token and try again.';
        expect(thrown).toBeInstanceOf(BadRequestException);
        expect((thrown as HttpException).message).toBe(words);
        expect(svc.logger.error).not.toHaveBeenCalled();
        expect(svc.logger.warn.mock.calls).toEqual([
            [
                {
                    message: 'Azure Repos integration refused',
                    context: 'AzureReposService',
                    error: (thrown as HttpException).cause,
                    metadata: {
                        ...metadata,
                        hostStatus: 401,
                        hostRequest: `GET ${base}/${AZURE_ORG}/_apis/projects`,
                        reason: words,
                    },
                },
            ],
        ]);
        // The host's answer is logged, without the token it was sent.
        const line = writtenError(svc.logger.warn.mock.calls[0][0].error);
        expect(JSON.parse(line).error.status).toBe(401);
        expect(line).not.toContain(TOKEN);
        expect(
            JSON.stringify(svc.logger.warn.mock.calls[0][0].metadata),
        ).not.toContain(TOKEN);
    });

    it('reports no current user for a token Azure DevOps refuses, not the sign-in page read as one', async () => {
        answers[`/${AZURE_ORG}/_apis/profile/profiles/me`] = refusesLikeAzure;
        answers['/_signin'] = signInPage;
        const svc = azure();
        svc.getAuthDetails = jest
            .fn()
            .mockResolvedValue({ orgName: AZURE_ORG, token: encrypt(TOKEN) });

        const user = await svc.getCurrentUser({ organizationAndTeamData: ORG });

        expect(user).toBeNull();
    });

    it('refuses in words an organization Azure DevOps does not know', async () => {
        const svc = azure();

        const thrown = await link(svc);

        expect(thrown).toBeInstanceOf(BadRequestException);
        expect((thrown as HttpException).message).toBe(
            'Azure Repos could not find what the connection points at (404). Check the host, the organization and the installation.',
        );
    });

    it('words an organization with no repositories the token can read', async () => {
        answers[`/${AZURE_ORG}/_apis/projects`] = {
            status: 200,
            body: { value: [{ id: 'p1', name: 'Project' }] },
        };
        answers[`/${AZURE_ORG}/p1/_apis/git/repositories`] = {
            status: 200,
            body: { value: [] },
        };
        const svc = azure();

        const thrown = await link(svc);

        expect(thrown).toBeInstanceOf(BadRequestException);
        expect((thrown as HttpException).message).toBe(
            'Azure DevOps shows no repositories this token can read in the organization. Check the organization name and that the token has the Code (Read) scope.',
        );
        expect(svc.logger.error).not.toHaveBeenCalled();
    });
});

describe('a connection the host drops mid-request, through the real clients', () => {
    const transient = (provider: string, code?: string) =>
        `Kodus could not reach the ${provider} host${code ? ` (${code})` : ''}. Try again in a few minutes, and check that the host accepts connections from Kodus.`;

    it('answers GitHub Enterprise with a worded 503, not a host 500', async () => {
        answers['/api/v3/user'] = 'drop';
        const svc: any = new GithubService(
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
        );
        svc.logger = logger();

        const thrown = await svc
            .createAuthIntegration({
                authMode: 'token',
                token: TOKEN,
                host: base,
                organizationAndTeamData: ORG,
            })
            .catch((e: unknown) => e);

        expect(thrown).toBeInstanceOf(HttpException);
        expect((thrown as HttpException).getStatus()).toBe(503);
        // Under jest's module sandbox the socket error loses its code crossing
        // realms (outside jest the answer names UND_ERR_SOCKET, covered with a
        // built error in integration-link-error.spec.ts); the request with no
        // answer is what makes it a 503 here.
        expect((thrown as HttpException).message).toBe(transient('GitHub'));
        expect(svc.logger.warn).not.toHaveBeenCalled();
        expect(svc.logger.error).toHaveBeenCalledTimes(1);
        const { metadata } = svc.logger.error.mock.calls[0][0];
        expect(metadata).toMatchObject({
            hostRequest: `GET ${base}/api/v3/user`,
        });
        expect(metadata).not.toHaveProperty('hostStatus');
        expect(JSON.stringify(metadata)).not.toContain(TOKEN);
    });

    it('answers Bitbucket Cloud with a worded 503, though its client drops the network error', async () => {
        mockBitbucketBaseUrl = `${base}/2.0`;
        answers['/2.0/user'] = 'drop';
        const svc: any = Object.create(BitbucketCloudService.prototype);
        svc.logger = logger();

        const thrown = await svc
            .createAuthIntegration({
                authMode: 'token',
                token: TOKEN,
                email: 'kody@example.test',
                organizationAndTeamData: ORG,
            })
            .catch((e: unknown) => e);

        expect(thrown).toBeInstanceOf(HttpException);
        expect((thrown as HttpException).getStatus()).toBe(503);
        expect((thrown as HttpException).message).toBe(
            transient('Bitbucket Cloud'),
        );
        expect(svc.logger.error).toHaveBeenCalledTimes(1);
        const { metadata } = svc.logger.error.mock.calls[0][0];
        expect(metadata).toMatchObject({
            hostRequest: `GET ${base}/2.0/user`,
        });
        expect(metadata).not.toHaveProperty('hostStatus');
        expect(JSON.stringify(metadata)).not.toContain(TOKEN);
    });
});
