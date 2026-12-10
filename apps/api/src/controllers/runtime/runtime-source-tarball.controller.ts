import { Body, Controller, HttpCode, Post, Res, StreamableFile } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';

import { Public } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';
import { RuntimeSourceTarballUseCase } from '@libs/runtime/api/application/use-cases/source-tarball.use-case';

/**
 * POST /internal/runtime/source-tarball — the Runtime worker redeems the
 * source ticket of an org connected with a PAT for one commit's tarball, so
 * the PAT never leaves the product. Not a user route: the only credential is
 * the ticket the product sealed, checked by the use case, hence @Public.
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
        @Res({ passthrough: true }) res: { once(event: 'close', listener: () => void): unknown; readonly writableEnded: boolean },
    ): Promise<StreamableFile> {
        // When the worker's request closes before the end, the download from GitHub stops with it.
        const gone = new AbortController();
        res.once('close', () => {
            if (!res.writableEnded) gone.abort();
        });
        const { stream, contentLength } = await this.sourceTarball.execute({ body, signal: gone.signal });
        return new StreamableFile(stream, { type: 'application/gzip', length: contentLength });
    }
}
