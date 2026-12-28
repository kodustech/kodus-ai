import { Body, Controller, HttpCode, HttpException, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import { z } from 'zod';

import { WARM_BINDABLE_KEY_PATTERN, WARM_KEY_PATTERN } from '@libs/runtime/fleet/warm-host';

import { FleetAuthGuard } from '../../shared/identity/internal-auth.guard';
import { peerIdentity } from '../../shared/identity/tls-identity';
import { FleetEnrollment } from '../enrollment/fleet-enrollment';
import { parseBody } from './parse-body';

const HostId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const MintBody = z.strictObject({
    hostId: HostId,
    poolId: z.string().min(1).max(160),
    /**
     * A perRun host's Run (run:<organizationId>/<runId>, or run:<organizationId>/<runId>/<base|pr|cold> for one side of a pair that does not fit one host, cold being the base built cold to confirm a PR's boot failure), a template's setup host (template:<organizationId>/<environmentId>),
     * one setup of an environment (setup:<organizationId>/<hash of the setup key>) or one shard of a suite run
     * (suite:<organizationId>/<suiteRunId>/<shard>).
     */
    boundKey: z
        .string()
        .regex(/^(?:(?:run|template|setup):[^/\s]{1,128}\/[^/\s]{1,128}|run:[^/\s]{1,128}\/[^/\s]{1,128}\/(?:base|pr|cold)|suite:[^/\s]{1,128}\/[^/\s]{1,128}\/\d{1,3}|warm:[^/\s]{1,128}\/[^/\s]{1,128}\/[a-f0-9]{12})$/)
        .nullable(),
    ttlSeconds: z.number().int().min(60).max(3600),
});

const BindBody = z.strictObject({ from: z.string().regex(new RegExp(WARM_KEY_PATTERN)), to: z.string().regex(new RegExp(WARM_BINDABLE_KEY_PATTERN)) });

const SEAL_STATUS = { no_cell: 404, not_template: 409, not_connected: 409, refused: 409 } as const;

const STATUS: Record<'unknown_pool' | 'static_pool' | 'already_registered', number> = { unknown_pool: 404, static_pool: 409, already_registered: 409 };

/**
 * runtime-fleet → hub (docs/runtime/host-providers.md §8.1): a fleet token for one host, and the retirement of a
 * host's cell before its destroy. Only the fleet's CN (RUNTIME_FLEET_ALLOWED_CNS), on the internal listener.
 */
@Controller('internal/fleet')
@UseGuards(FleetAuthGuard)
export class FleetInternalController {
    constructor(@Inject(FleetEnrollment) private readonly fleet: FleetEnrollment) {}

    @Post('registration-tokens')
    @HttpCode(200)
    async mint(@Req() req: { socket?: unknown }, @Body() body: unknown) {
        const b = parseBody(MintBody, body);
        const r = await this.fleet.mint({ hostId: b.hostId, poolId: b.poolId, boundKey: b.boundKey ?? null, ttlSeconds: b.ttlSeconds, issuedBy: callerOf(req) });
        if (r.ok === false) throw new HttpException({ code: r.reason }, STATUS[r.reason]);
        return { token: r.token, expiresAt: r.expiresAt };
    }

    @Post('hosts/:hostId/retire')
    @HttpCode(200)
    async retire(@Req() req: { socket?: unknown }, @Param('hostId') hostId: string) {
        const id = parseBody(HostId, hostId);
        return { cellId: await this.fleet.retire(id, callerOf(req)) };
    }

    /** Binds a warm host's cell to one Run's key (docs section 7.0.1): once, same organization, only a cell that never served. */
    @Post('hosts/:hostId/bind')
    @HttpCode(200)
    async bind(@Req() req: { socket?: unknown }, @Param('hostId') hostId: string, @Body() body: unknown) {
        const b = parseBody(BindBody, body);
        const r = await this.fleet.bind(parseBody(HostId, hostId), b.from, b.to, callerOf(req));
        if (r.ok === false) throw new HttpException({ code: r.reason }, 409);
        return { cellId: r.cellId };
    }

    /** Asks the template setup host's connected cell to seal itself; answers once the cell acked (docs §8.2). */
    @Post('hosts/:hostId/seal')
    @HttpCode(200)
    async seal(@Req() req: { socket?: unknown }, @Param('hostId') hostId: string) {
        const r = await this.fleet.seal(parseBody(HostId, hostId), callerOf(req));
        if (r.ok === false) throw new HttpException({ code: r.reason, ...(r.code ? { cellCode: r.code } : {}), ...(r.detail ? { cellDetail: r.detail } : {}) }, SEAL_STATUS[r.reason]);
        return { cellId: r.cellId, ...(r.bakeImagesKept !== undefined ? { bakeImagesKept: r.bakeImagesKept } : {}), ...(r.bakeImagesWanted !== undefined ? { bakeImagesWanted: r.bakeImagesWanted } : {}) };
    }

    /** Whether the host's cell is connected: after a seal the fleet waits for it to be gone. */
    @Post('hosts/:hostId/connection')
    @HttpCode(200)
    async connection(@Param('hostId') hostId: string) {
        return this.fleet.hostConnection(parseBody(HostId, hostId));
    }
}

/** The fleet's CN for the audit fields, or the plaintext test mode's name. */
function callerOf(req: { socket?: unknown }): string {
    const s = req.socket as { getPeerCertificate?: () => { subject?: Record<string, string> } } | undefined;
    const cn = s?.getPeerCertificate ? peerIdentity(s.getPeerCertificate()?.subject as Record<string, string | string[] | undefined>).cn : undefined;
    return cn ?? 'runtime-fleet';
}
