import { Controller, Get, Param, Res } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';

import { Public } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';
import { GetPublicEvidenceImageUseCase } from '@libs/runtime/api/application/use-cases/public-evidence-image.use-case';

/**
 * GET /runtime/public/evidence/:token: one screenshot of a browser probe, the
 * image the Runtime PR comment embeds (docs/runtime/evidence-images.md).
 * GitHub's camo proxy fetches it without any login, so the route is @Public
 * and the long random token is the only credential. It serves an image and
 * nothing else: the stored content type, no sniffing, no script, no frame.
 */
@ApiExcludeController()
@Public()
@Controller('runtime/public/evidence')
export class RuntimePublicEvidenceController {
    constructor(private readonly image: GetPublicEvidenceImageUseCase) {}

    @Get(':token')
    async getImage(@Param('token') token: string, @Res() res: Response): Promise<void> {
        let found: Awaited<ReturnType<GetPublicEvidenceImageUseCase['execute']>>;
        try {
            found = await this.image.execute(token);
        } catch (error) {
            // A refusal or a store outage is never cached: a store that comes back serves the image on the next fetch.
            res.setHeader('Cache-Control', 'no-store');
            res.setHeader('X-Content-Type-Options', 'nosniff');
            throw error;
        }
        res.status(200);
        res.setHeader('Content-Type', found.contentType);
        res.setHeader('Content-Length', String(found.body.length));
        res.setHeader('Cache-Control', `public, max-age=${found.maxAgeSeconds}`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
        // Another origin (camo, a browser on github.com) embeds it: helmet's same-origin default would refuse that.
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Referrer-Policy', 'no-referrer');
        res.setHeader('Content-Disposition', 'inline');
        res.end(found.body);
    }
}
