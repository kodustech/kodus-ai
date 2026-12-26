import { Public } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';
import {
    ITeamCliKeyService,
    TEAM_CLI_KEY_SERVICE_TOKEN,
} from '@libs/organization/domain/team-cli-key/contracts/team-cli-key.service.contract';
import { TEAM_CLI_KEY_CAPABILITIES } from '@libs/organization/domain/team-cli-key/interfaces/team-cli-key.interface';
import {
    DEEP_SCAN_NOT_ENABLED_MESSAGE,
    DeepScanGate,
} from '@libs/security-scan/application/deep-scan.gate';
import {
    AUTHENTICATED_RATE_LIMITER_SERVICE_TOKEN,
    IAuthenticatedRateLimiterService,
} from '@libs/cli-review/domain/contracts/authenticated-rate-limiter.service.contract';
import { ReleaseGateUseCase } from '@libs/security-scan/application/release-gate.use-case';
import {
    DEFAULT_FAIL_ON,
    GATE_SEVERITIES,
    gateSeverity,
    parseCommit,
    parseMaxAge,
} from '@libs/security-scan/domain/release-gate';
import {
    BadRequestException,
    Controller,
    ForbiddenException,
    Get,
    Headers,
    HttpException,
    HttpStatus,
    Inject,
    Query,
    UnauthorizedException,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { ApiStandardResponses } from '../../docs/api-standard-responses.decorator';

/**
 * The deep scan release gate, for a pipeline: a team key with
 * `securityGate:read` reads it for the repositories its list names.
 */
@ApiTags('CLI Security Gate')
@ApiStandardResponses()
@Public()
@Controller('cli/security-gate')
export class CliSecurityGateController {
    constructor(
        @Inject(TEAM_CLI_KEY_SERVICE_TOKEN)
        private readonly teamCliKeyService: ITeamCliKeyService,
        private readonly releaseGate: ReleaseGateUseCase,
        private readonly deepScanGate: DeepScanGate,
        @Inject(AUTHENTICATED_RATE_LIMITER_SERVICE_TOKEN)
        private readonly rateLimiter: IAuthenticatedRateLimiterService,
    ) {}

    @Get()
    @ApiOperation({
        summary: 'Deep scan release gate',
        description:
            'Whether a repository may ship as far as its deep scan knows, for code only. `fail`: open issues the independent check verified at or above `failOn` (default high). `pass`: none, the latest code scan read its whole plan, and the latest report has no live key, high agent risk, failed cloud account or unchecked dependencies. `unknown`: never scanned, the scan is older than `maxAge` or not of `commit` (stale-scan), the scan was partial, or the report has one of those concerns (see `concerns`). Treat `unknown` as not passing. Compare `scan.commitSha` and `scan.finishedAt` with the commit you are releasing. The scan reads the default branch, so this gates a deploy or a release, not a pull request.',
    })
    @ApiHeader({
        name: 'x-team-key',
        required: false,
        description:
            'Team key with securityGate:read (alternative to Authorization: Bearer)',
    })
    @ApiHeader({
        name: 'authorization',
        required: false,
        description: 'Bearer team key (alternative to x-team-key)',
    })
    @ApiQuery({
        name: 'repository',
        required: true,
        type: String,
        description: 'Repository id or owner/name, among the key repositories',
    })
    @ApiQuery({
        name: 'failOn',
        required: false,
        enum: GATE_SEVERITIES,
        description: `Lowest severity that fails the gate (default ${DEFAULT_FAIL_ON})`,
    })
    @ApiQuery({
        name: 'commit',
        required: false,
        type: String,
        description:
            'Commit you release (7 to 40 hex characters). The answer is unknown (stale-scan) unless the latest code scan is of it',
    })
    @ApiQuery({
        name: 'maxAge',
        required: false,
        type: String,
        description:
            'Longest age of the latest code scan: seconds, or like 24h (60s to 90d). Older answers unknown (stale-scan)',
    })
    async gate(
        @Headers('x-team-key') teamKey?: string,
        @Headers('authorization') authHeader?: string,
        @Query('repository') repository?: string,
        @Query('failOn') failOn?: string,
        @Query('commit') commit?: string,
        @Query('maxAge') maxAge?: string,
    ) {
        const key = await this.resolveKey(teamKey, authHeader);
        // First, so a key that cannot read the gate never spends its quota.
        if (
            !key.capabilities.includes(
                TEAM_CLI_KEY_CAPABILITIES.SECURITY_GATE_READ,
            )
        ) {
            throw new ForbiddenException(
                'This team key cannot read the security gate',
            );
        }
        // Before any read: the counter is the gate's own, not the review's.
        const limit = await this.rateLimiter.checkRateLimit(
            `gate:${key.teamId}`,
        );
        if (!limit.allowed) {
            throw new HttpException(
                {
                    message: `Too many gate requests for this team. Try again after ${
                        limit.resetAt?.toISOString() ?? 'a while'
                    }.`,
                    details: {
                        remaining: limit.remaining,
                        resetAt: limit.resetAt?.toISOString(),
                    },
                },
                HttpStatus.TOO_MANY_REQUESTS,
            );
        }
        if (!(await this.deepScanGate.isEnabledFor(key.organizationId))) {
            throw new ForbiddenException(DEEP_SCAN_NOT_ENABLED_MESSAGE);
        }
        if (typeof repository !== 'string' || !repository.trim()) {
            throw new BadRequestException('repository is required');
        }
        const severity =
            failOn === undefined ? undefined : gateSeverity(failOn);
        if (failOn !== undefined && !severity) {
            throw new BadRequestException(
                `failOn must be one of ${GATE_SEVERITIES.join(', ')}`,
            );
        }
        const asked = commit === undefined ? undefined : parseCommit(commit);
        if (commit !== undefined && !asked) {
            throw new BadRequestException(
                'commit must be 7 to 40 hexadecimal characters.',
            );
        }
        const maxAgeSeconds =
            maxAge === undefined ? undefined : parseMaxAge(maxAge);
        if (maxAge !== undefined && maxAgeSeconds === null) {
            throw new BadRequestException(
                'maxAge must be a number of seconds or like 24h.',
            );
        }
        return this.releaseGate.check({
            organizationId: key.organizationId,
            reach: key.repositoryIds,
            repository: repository.slice(0, 200),
            ...(severity ? { failOn: severity } : {}),
            ...(asked ? { commit: asked } : {}),
            ...(maxAgeSeconds ? { maxAgeSeconds } : {}),
        });
    }

    private async resolveKey(teamKey?: string, authHeader?: string) {
        const bearer = authHeader?.replace(/^Bearer\s+/i, '');
        const resolved = teamKey || bearer;
        if (!resolved || !resolved.startsWith('kodus_')) {
            throw new UnauthorizedException('Team API key required');
        }
        const data = await this.teamCliKeyService.validateKey(resolved);
        if (!data?.team?.uuid || !data?.organization?.uuid) {
            throw new UnauthorizedException('Invalid or revoked team API key');
        }
        return {
            teamId: data.team.uuid,
            organizationId: data.organization.uuid,
            capabilities: (data.config?.capabilities ?? []) as string[],
            // An empty or missing list reaches no repository.
            repositoryIds: (data.config?.repositoryIds ?? []).map(String),
        };
    }
}
