import { Body, Controller, HttpCode, Post, Res, StreamableFile } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';

import { Public } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';
import { RuntimeSourceTarballUseCase, SourceTarballBusyException } from '@libs/runtime/api/application/use-cases/source-tarball.use-case';
import { SOURCE_SCOPE_HEADER } from '@libs/runtime/run/source-ticket';

type RedeemResponse = {
    once(event: 'close', listener: () => void): unknown;
    setHeader(name: string, value: string): unknown;
    readonly writableEnded: boolean;
};

/**
 * POST /internal/runtime/source-tarball — the Runtime worker redeems the
 * source ticket of an org connected with a PAT for one commit's tarball, so
 * the PAT never leaves the product; the answer carries the source scope in
 * SOURCE_SCOPE_HEADER. POST /internal/runtime/source-tarball/authorize
 * (SOURCE_AUTHORIZE_PATH) answers that scope without downloading; POST
 * .../source-tarball/link (SOURCE_LINK_PATH) answers the forge's own signed
 * archive URL, when it has one, for the cell to download from the forge. Not user
 * routes: the only credential is the ticket the product sealed, checked by the
 * use case, hence @Public.
 */
@ApiExcludeController()
@Public()
@Controller('internal/runtime')
export class RuntimeSourceTarballController {
    constructor(private readonly sourceTarball: RuntimeSourceTarballUseCase) {}

    @Post('source-tarball')
    @HttpCode(200)
    // Body: SourceTarballBodySchema (strict), validated by the use case.
    async downloadSource(
        @Body() body: unknown,
        @Res({ passthrough: true }) res: RedeemResponse,
    ): Promise<StreamableFile> {
        // When the worker's request closes before the end, the download from the Git platform stops with it.
        const gone = new AbortController();
        res.once('close', () => {
            if (!res.writableEnded) gone.abort();
        });
        try {
            const { stream, contentLength, format, scope } = await this.sourceTarball.execute({ body, signal: gone.signal });
            res.setHeader(SOURCE_SCOPE_HEADER, scope);
            return new StreamableFile(stream, { type: format === 'zip' ? 'application/zip' : 'application/gzip', length: contentLength });
        } catch (error) {
            retryAfterOnBusy(error, res);
            throw error;
        }
    }

    @Post('source-tarball/link')
    @HttpCode(200)
    // Body: SourceTarballBodySchema (strict), validated by the use case. The answer's url is a short-lived secret: never logged.
    async linkSource(
        @Body() body: unknown,
        @Res({ passthrough: true }) res: RedeemResponse,
    ): Promise<{ url: string } | { url: null; reason: string }> {
        try {
            return await this.sourceTarball.link({ body });
        } catch (error) {
            retryAfterOnBusy(error, res);
            throw error;
        }
    }

    @Post('source-tarball/authorize')
    @HttpCode(200)
    // Body: SourceTarballBodySchema (strict), validated by the use case. GitHub is not called.
    async authorizeSource(
        @Body() body: unknown,
        @Res({ passthrough: true }) res: RedeemResponse,
    ): Promise<{ scope: string }> {
        try {
            return await this.sourceTarball.authorize({ body });
        } catch (error) {
            retryAfterOnBusy(error, res);
            throw error;
        }
    }
}

/** 503 busy: the worker waits this long before it asks again. */
function retryAfterOnBusy(error: unknown, res: RedeemResponse): void {
    if (error instanceof SourceTarballBusyException) res.setHeader('Retry-After', String(error.retryAfterSeconds));
}
