import type { NestExpressApplication } from '@nestjs/platform-express';
import * as bodyParser from 'body-parser';

/** Largest webhook body accepted; providers send whole pull requests. */
export const WEBHOOK_BODY_LIMIT = '25mb';

/**
 * Body parsing of the webhooks service, shared by main.ts and the specs.
 *
 * Both parsers keep the exact bytes received on `req.rawBody`: signed
 * callbacks (billing, git providers) are verified with an HMAC over them, and the bytes of
 * a re-serialized `req.body` would not match. These parsers run before
 * Nest's own, which then sees the body already read and skips it.
 */
export function configureWebhookBodyParsing(app: NestExpressApplication): void {
    app.use(
        bodyParser.json({
            limit: WEBHOOK_BODY_LIMIT,
            verify: (req: any, _res, buf) => {
                req.rawBody = buf;
            },
        }),
    );
    app.use(
        bodyParser.urlencoded({
            limit: WEBHOOK_BODY_LIMIT,
            extended: true,
            verify: (req: any, _res, buf) => {
                req.rawBody = buf;
            },
        }),
    );
}
