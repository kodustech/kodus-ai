// What Kody can ask the API for in a member's chat: production's catalog
// (apps/api/src/docs/operation-catalog.ts) read from the real ApiModule, built
// in Nest's preview mode, so no provider is instantiated and nothing connects.
//
// Require it after eval-kit's countTokens(): it loads the API's TypeScript.
const { NestFactory } = require('@nestjs/core');

async function apiOperations() {
    process.env.API_PORT ||= '3001';
    process.env.API_RABBITMQ_ENABLED ||= 'false';
    const { NEST_APP_OPTIONS } = require('../../libs/core/infrastructure/nest/nest-app-options.ts');
    const { ApiModule } = require('../../apps/api/src/api.module.ts');
    const { readOperationCatalog } = require('../../apps/api/src/docs/operation-catalog.ts');
    const app = await NestFactory.create(ApiModule, { ...NEST_APP_OPTIONS, preview: true, abortOnError: false, logger: ['error'] });
    try {
        return readOperationCatalog(app);
    } finally {
        await app.close();
    }
}

module.exports = { apiOperations };
