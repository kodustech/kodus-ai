import { Controller, Get, Param, Res } from '@nestjs/common';
import type { Response } from 'express';
import { Public } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';
import { CloudConnections } from '@libs/security-scan/application/cloud-connections';

// Providers require raw discovery and public keys, without the API data envelope.
@Public()
@Controller('cloud-identity')
export class CloudIdentityController {
    constructor(private readonly connections: CloudConnections) {}
    @Get(':id/.well-known/openid-configuration')
    async discovery(@Param('id') id: string, @Res() response: Response) {
        const { issuer } = await this.connections.publicIdentity(id);
        response.json({
            issuer,
            jwks_uri: issuer + '/keys',
            response_types_supported: ['id_token'],
            subject_types_supported: ['public'],
            id_token_signing_alg_values_supported: ['RS256'],
        });
    }
    @Get(':id/keys')
    async keys(@Param('id') id: string, @Res() response: Response) {
        // Every key version still allowed to verify, read from OpenBao.
        const { keys } = await this.connections.publicIdentity(id);
        response.json({ keys });
    }
}
