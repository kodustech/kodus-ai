import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';

import { encrypt } from '@libs/common/utils/crypto';

import { codeHostCredentialRefusal } from '../code-host-credential-refusal';
import { AzureReposRequestHelper } from './azure-repos-request-helper';

/**
 * Tests for the two pre-existing bugs in the Azure DevOps adapter
 * that surfaced once the structured logger stopped masking errors
 * under `loggerFallback: true / RangeError`:
 *
 *  1. `mapAzureStatusToFileChangeStatus` only handles bare verbs
 *     ('add', 'edit', 'rename', ...) but Azure's `VersionControlChangeType`
 *     is a bit-flag enum that serializes as a comma-joined string when
 *     more than one flag is set (e.g. 'add, edit', 'sourceRename, edit',
 *     'rename, edit'). Anything compound falls through the switch into
 *     the 'changed' default, which is NOT equal to 'added' — so
 *     `_generateFileDiffForAzure` then tries to fetch the file at the
 *     base commit even for newly-added files, producing pointless 404s
 *     on every `.gitkeep` and other freshly-added file in big PRs.
 *
 *  2. `getFileContent` catches the AxiosError 404 and wraps it in a
 *     plain `new Error('File not found...')` whose only
 *     reference back to the original is via `cause`. The caller
 *     (`_generateFileDiffForAzure`) checks `error.status === 404` to
 *     decide between 'warn + treat as empty content' (correct path)
 *     and 'log full error + throw' (error path). Without `status`
 *     preserved on the wrapper, the 404 always hits the error path.
 *
 * These tests pin both bugs before the fix and lock the correct
 * behavior after.
 */

describe('AzureReposRequestHelper.mapAzureStatusToFileChangeStatus', () => {
    let helper: AzureReposRequestHelper;

    beforeEach(() => {
        helper = new AzureReposRequestHelper();
    });

    describe('bare verbs (already worked)', () => {
        it.each([
            ['add', 'added'],
            ['added', 'added'],
            ['edit', 'modified'],
            ['modified', 'modified'],
            ['delete', 'removed'],
            ['removed', 'removed'],
            ['rename', 'renamed'],
            ['renamed', 'renamed'],
            ['copy', 'copied'],
            ['copied', 'copied'],
            ['unchanged', 'unchanged'],
        ])('maps "%s" → "%s"', (input, expected) => {
            expect(helper.mapAzureStatusToFileChangeStatus(input)).toBe(
                expected,
            );
        });

        it('is case-insensitive on bare verbs', () => {
            expect(helper.mapAzureStatusToFileChangeStatus('ADD')).toBe(
                'added',
            );
            expect(helper.mapAzureStatusToFileChangeStatus('Edit')).toBe(
                'modified',
            );
        });

        it('returns "changed" as the safe default for unknown verbs', () => {
            expect(helper.mapAzureStatusToFileChangeStatus('unknown')).toBe(
                'changed',
            );
        });
    });

    describe('compound bit-flag values (the .gitkeep bug)', () => {
        // Azure's VersionControlChangeType is a bit-flag, serialized
        // as a comma-joined string. Real-world examples observed in
        // production logs against Discourse repos:
        //   "add, edit"          — newly-added file then immediately edited
        //   "edit, rename"       — renamed file plus content change
        //   "sourceRename, edit" — the destination side of a rename
        //   "delete, sourceRename" — old path of a rename (source side)
        //
        // Resolution priority: delete > add > rename > edit > else.
        // Reason for the order:
        //   - delete dominates because if the file is removed, there
        //     is nothing to diff against the target commit.
        //   - add dominates over edit/rename because the file did not
        //     exist before — fetching at baseCommit is guaranteed 404.
        //   - rename dominates over edit so we route to the renamed
        //     path with originalPath.
        //   - edit is the catch-all for "changed but still here".

        it('"add, edit" → "added" (was wrongly "changed" pre-fix)', () => {
            expect(helper.mapAzureStatusToFileChangeStatus('add, edit')).toBe(
                'added',
            );
        });

        it('"edit, add" → "added" (token order must not matter)', () => {
            expect(helper.mapAzureStatusToFileChangeStatus('edit, add')).toBe(
                'added',
            );
        });

        it('"edit, rename" → "renamed"', () => {
            expect(
                helper.mapAzureStatusToFileChangeStatus('edit, rename'),
            ).toBe('renamed');
        });

        it('"sourceRename, edit" → "renamed"', () => {
            expect(
                helper.mapAzureStatusToFileChangeStatus('sourceRename, edit'),
            ).toBe('renamed');
        });

        it('"delete, sourceRename" → "removed" (delete dominates)', () => {
            expect(
                helper.mapAzureStatusToFileChangeStatus('delete, sourceRename'),
            ).toBe('removed');
        });

        it('handles extra whitespace and mixed casing', () => {
            expect(
                helper.mapAzureStatusToFileChangeStatus(' Add ,  Edit '),
            ).toBe('added');
            expect(helper.mapAzureStatusToFileChangeStatus('EDIT,RENAME')).toBe(
                'renamed',
            );
        });

        it('still returns "changed" when no recognized verb is present', () => {
            expect(
                helper.mapAzureStatusToFileChangeStatus('encoding, property'),
            ).toBe('changed');
        });
    });
});

describe('AzureReposRequestHelper.getFileContent — 404 wrapper preserves status', () => {
    let helper: AzureReposRequestHelper;
    let axiosInstance: { get: jest.Mock };

    beforeEach(() => {
        helper = new AzureReposRequestHelper();
        axiosInstance = { get: jest.fn() };
        jest.spyOn(helper as any, 'azureRequest').mockResolvedValue(
            axiosInstance,
        );
    });

    /**
     * Builds an AxiosError-shaped object the way axios produces them.
     * The helper's catch block only checks `error.response.status`, so
     * a minimal stub is enough; no need to depend on the real `axios`.
     */
    function axios404(): any {
        const err: any = new Error('Request failed with status code 404');
        err.name = 'AxiosError';
        err.response = { status: 404, data: {} };
        return err;
    }

    it('throws an error with status=404 attached when Azure returns 404', async () => {
        // Both attempts in getFileContent (the items?path= path and the
        // items/<path>?version= fallback) must fail for the catch to
        // be reached.
        axiosInstance.get.mockRejectedValue(axios404());

        let thrown: any;
        try {
            await helper.getFileContent({
                orgName: 'org',
                token: 'enc-token',
                projectId: 'proj',
                repositoryId: 'repo',
                filePath: '/app/assets/javascripts/admin/app/.gitkeep',
                commitId: '8646c21',
            });
        } catch (e) {
            thrown = e;
        }

        expect(thrown).toBeDefined();
        // The wrapper message remains so existing log greps still match.
        expect(thrown.message).toContain('File not found');
        expect(thrown.message).toContain(
            '/app/assets/javascripts/admin/app/.gitkeep',
        );
        // The fix: status is preserved on the rethrown error so the
        // caller in `_generateFileDiffForAzure` (line ~3548) can
        // branch on `error.status === 404` and route to the cheap
        // 'treat as empty content' warn path instead of the noisy
        // 'log full stack + rethrow' error path.
        expect(thrown.status).toBe(404);
        // The original AxiosError remains reachable via cause for
        // anyone who needs the request context.
        expect(thrown.cause).toBeDefined();
        expect(thrown.cause.response?.status).toBe(404);
    });

    it('does NOT attach status=404 for non-404 errors (e.g. 500)', async () => {
        const err500: any = new Error('Request failed with status code 500');
        err500.response = { status: 500, data: {} };
        axiosInstance.get.mockRejectedValue(err500);

        let thrown: any;
        try {
            await helper.getFileContent({
                orgName: 'org',
                token: 'enc-token',
                projectId: 'proj',
                repositoryId: 'repo',
                filePath: '/server-glitch.ts',
                commitId: 'abc123',
            });
        } catch (e) {
            thrown = e;
        }

        // 500s and other transient failures bubble up as-is (no
        // wrapper) so the caller's outer try/catch logs them with
        // full context. Asserting `status !== 404` here is the
        // anti-regression — we never want a non-404 to be miscoded
        // as 404 and silently swallowed downstream.
        expect(thrown).toBeDefined();
        expect(thrown.status).not.toBe(404);
    });
});

describe('AzureReposRequestHelper.getDiff — pages until allChangesIncluded', () => {
    let helper: AzureReposRequestHelper;
    let axiosInstance: { get: jest.Mock };

    const params = {
        orgName: 'org',
        token: 'enc-token',
        projectId: 'proj',
        repositoryId: 'repo',
        baseCommit: 'base-sha',
        targetCommitId: 'head-sha',
    };

    const blob = (path: string) => ({
        changeType: 'add',
        item: { path, gitObjectType: 'blob' },
    });

    beforeEach(() => {
        helper = new AzureReposRequestHelper();
        axiosInstance = { get: jest.fn() };
        jest.spyOn(helper as any, 'azureRequest').mockResolvedValue(
            axiosInstance,
        );
    });

    it('reads every page and reports the diff as complete', async () => {
        // Azure leaves `allChangesIncluded` out of a page that was cut off.
        axiosInstance.get
            .mockResolvedValueOnce({
                data: { changes: [blob('/a.ts'), blob('/b.ts')] },
            })
            .mockResolvedValueOnce({
                data: { changes: [blob('/z.ts')], allChangesIncluded: true },
            });

        const result = await helper.getDiff(params);

        expect(result.allChangesIncluded).toBe(true);
        expect(result.changes.map((c) => c.item?.path)).toEqual([
            '/a.ts',
            '/b.ts',
            '/z.ts',
        ]);
        const urls = axiosInstance.get.mock.calls.map(([url]) => url);
        expect(urls[0]).toContain('$skip=0');
        expect(urls[1]).toContain('$skip=2');
        expect(urls.every((url) => url.includes('$top='))).toBe(true);
    });

    it('reports the diff as incomplete when a page comes back empty without the flag', async () => {
        axiosInstance.get
            .mockResolvedValueOnce({ data: { changes: [blob('/a.ts')] } })
            .mockResolvedValueOnce({ data: { changes: [] } });

        const result = await helper.getDiff(params);

        expect(result.allChangesIncluded).toBe(false);
        expect(result.changes).toHaveLength(1);
    });

    it('reports the diff as incomplete when a page has no changes list', async () => {
        axiosInstance.get.mockResolvedValueOnce({
            data: { allChangesIncluded: true },
        });

        const result = await helper.getDiff(params);

        expect(result.allChangesIncluded).toBe(false);
    });

    it('stops at the page cap and reports the diff as incomplete', async () => {
        axiosInstance.get.mockResolvedValue({
            data: { changes: [blob('/a.ts')] },
        });

        const result = await helper.getDiff(params);

        expect(result.allChangesIncluded).toBe(false);
        expect(axiosInstance.get.mock.calls.length).toBeLessThanOrEqual(50);
    });
});

describe('AzureReposRequestHelper.getRepositoryContentFile — branch or tag', () => {
    let helper: AzureReposRequestHelper;
    let axiosInstance: { get: jest.Mock };
    const params = {
        orgName: 'org',
        token: 't',
        projectId: 'p',
        repositoryId: 'r',
        filePath: 'rules/valves.md',
    };
    const versionNotFound = () =>
        Object.assign(new Error('404'), {
            response: {
                status: 404,
                data: {
                    message:
                        'TF401175: The version descriptor <Branch: v3> could not be resolved',
                },
            },
        });

    beforeEach(() => {
        helper = new AzureReposRequestHelper();
        axiosInstance = { get: jest.fn() };
        jest.spyOn(helper as any, 'azureRequest').mockResolvedValue(
            axiosInstance,
        );
    });

    it('reads a branch as a branch', async () => {
        axiosInstance.get.mockResolvedValue({ data: { content: 'x' } });

        await expect(
            helper.getRepositoryContentFile({ ...params, branch: 'main' }),
        ).resolves.toEqual({ content: 'x' });
        expect(axiosInstance.get.mock.calls[0][0]).toContain(
            'versionDescriptor.version=main&versionDescriptor.versionType=branch',
        );
    });

    it('reads a pinned tag as a tag when no branch has that name', async () => {
        axiosInstance.get
            .mockRejectedValueOnce(versionNotFound())
            .mockResolvedValueOnce({ data: { content: 'tagged' } });

        await expect(
            helper.getRepositoryContentFile({ ...params, branch: 'v3' }),
        ).resolves.toEqual({ content: 'tagged' });
        expect(axiosInstance.get.mock.calls[1][0]).toContain(
            'versionDescriptor.version=v3&versionDescriptor.versionType=tag',
        );
    });

    it('does not retry the default branch as a tag', async () => {
        axiosInstance.get.mockRejectedValueOnce(versionNotFound());

        await expect(
            helper.getRepositoryContentFile(params),
        ).rejects.toBeDefined();
        expect(axiosInstance.get).toHaveBeenCalledTimes(1);
    });

    it('reads refs/tags/ directly as a tag, and rethrows other errors', async () => {
        axiosInstance.get.mockResolvedValueOnce({ data: { content: 't' } });
        await helper.getRepositoryContentFile({
            ...params,
            branch: 'refs/tags/v3',
        });
        expect(axiosInstance.get).toHaveBeenCalledTimes(1);
        expect(axiosInstance.get.mock.calls[0][0]).toContain(
            'versionDescriptor.version=v3&versionDescriptor.versionType=tag',
        );

        axiosInstance.get.mockRejectedValueOnce(
            Object.assign(new Error('500'), { response: { status: 500 } }),
        );
        await expect(
            helper.getRepositoryContentFile({ ...params, branch: 'main' }),
        ).rejects.toThrow('500');
    });

    it('does not retry a file that is missing on an existing branch', async () => {
        axiosInstance.get.mockRejectedValueOnce(
            Object.assign(new Error('404'), {
                response: {
                    status: 404,
                    data: { message: 'TF401174: The item could not be found' },
                },
            }),
        );

        await expect(
            helper.getRepositoryContentFile({ ...params, branch: 'main' }),
        ).rejects.toThrow('404');
        expect(axiosInstance.get).toHaveBeenCalledTimes(1);
    });
});

it('reads Azure label names from the separate PR labels endpoint', async () => {
    const helper = new AzureReposRequestHelper();
    const get = jest
        .fn()
        .mockResolvedValueOnce({ data: { pullRequestId: 248 } })
        .mockResolvedValue({
            data: { count: 2, value: [{ name: 'bug' }, { name: 'urgent' }] },
        });
    jest.spyOn(helper as any, 'azureRequest').mockResolvedValue({ get });
    await expect(
        helper.getPullRequestDetails({
            includeAgentLabels: true,
            orgName: 'org',
            token: 'token',
            projectId: 'project',
            repositoryId: 'repo',
            prId: 248,
        }),
    ).resolves.toEqual({ pullRequestId: 248, agentLabels: ['bug', 'urgent'] });
    expect(get).toHaveBeenCalledWith(
        '/project/_apis/git/repositories/repo/pullRequests/248/labels?api-version=7.1',
    );
});

it('keeps Azure credentials out of retryable label errors', async () => {
    const helper = new AzureReposRequestHelper();
    const token = 'canary-azure-label-secret';
    const get = jest
        .fn()
        .mockResolvedValueOnce({ data: { pullRequestId: 248 } })
        .mockRejectedValueOnce(new Error('ECONNRESET ' + token));
    jest.spyOn(helper as any, 'azureRequest').mockResolvedValue({ get });
    const error = await helper
        .getPullRequestDetails({
            orgName: 'org',
            token,
            projectId: 'project',
            repositoryId: 'repo',
            prId: 248,
            includeAgentLabels: true,
        })
        .catch((error) => error);
    expect(error.message).toBe('Azure PR labels temporarily unavailable');
    expect(JSON.stringify([error, error.stack, get.mock.calls])).not.toContain(
        token,
    );
});

it.each([
    { value: [], expected: [] },
    { value: [{ name: 'bug' }, {}], expected: undefined },
    { value: [{ name: '  ' }], expected: undefined },
    { value: null, expected: undefined },
])(
    'distinguishes Azure labels $value from missing data',
    async ({ value, expected }) => {
        const helper = new AzureReposRequestHelper();
        const get = jest
            .fn()
            .mockResolvedValueOnce({ data: { pullRequestId: 248 } })
            .mockResolvedValueOnce({ data: { value } });
        jest.spyOn(helper as any, 'azureRequest').mockResolvedValue({ get });
        await expect(
            helper.getPullRequestDetails({
                orgName: 'org',
                token: 'token',
                projectId: 'project',
                repositoryId: 'repo',
                prId: 248,
                includeAgentLabels: true,
            }),
        ).resolves.toStrictEqual({ pullRequestId: 248, agentLabels: expected });
    },
);

describe('AzureReposRequestHelper — a refused PAT (#2202)', () => {
    /**
     * Azure DevOps answers a PAT it does not accept with a 302 to its
     * sign-in page, which axios follows to a 203 HTML page, unless the
     * client asks for a plain 401 with `X-TFS-FedAuthRedirect: Suppress`.
     * Measured against dev.azure.com on 2026-12-08.
     */
    const fakeAzure = async (config: InternalAxiosRequestConfig) => {
        if (config.headers?.['X-TFS-FedAuthRedirect'] !== 'Suppress') {
            return {
                status: 203,
                statusText: 'Non-Authoritative Information',
                data: '<html><title>Sign in to your account</title></html>',
                headers: { 'content-type': 'text/html; charset=utf-8' },
                config,
            };
        }
        throw new AxiosError(
            'Request failed with status code 401',
            AxiosError.ERR_BAD_REQUEST,
            config,
            null,
            {
                status: 401,
                statusText: 'Unauthorized',
                data: { message: 'TF400813: The user is not authorized' },
                headers: { 'content-type': 'application/json' },
                config,
            },
        );
    };

    beforeEach(() => {
        const realCreate = axios.create.bind(axios);
        jest.spyOn(axios, 'create').mockImplementation((config) => {
            const instance = realCreate(config);
            instance.defaults.adapter = fakeAzure;
            return instance;
        });
    });

    afterEach(() => jest.restoreAllMocks());

    it('rejects the commit list with a readable 401 instead of reading the sign-in page as no commits', async () => {
        const helper = new AzureReposRequestHelper();

        const error = await helper
            .getCommitsForPullRequest({
                orgName: 'acme',
                token: encrypt('not-a-valid-pat'),
                projectId: 'proj',
                repositoryId: 'repo',
                prId: 7,
            })
            .then(
                () => undefined,
                (e: unknown) => e,
            );

        expect(error).toBeDefined();
        expect(codeHostCredentialRefusal(error)).toEqual({ status: 401 });
    });
});
