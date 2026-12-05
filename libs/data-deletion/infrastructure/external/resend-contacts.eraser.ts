import { Injectable } from '@nestjs/common';

import { ResendClientProvider } from '@libs/common/email/services/resend.client';
import {
    ErasableUser,
    ExternalErasureResult,
    IExternalProcessorEraser,
} from '@libs/data-deletion/domain/contracts/external-eraser.contract';

/** Removes the Resend contact created at signup (`EmailService.createContact`). */
@Injectable()
export class ResendContactsEraser implements IExternalProcessorEraser {
    readonly processor = 'resend';

    constructor(private readonly resend: ResendClientProvider) {}

    async eraseOrganization(input: {
        organizationId: string;
        users: ErasableUser[];
    }): Promise<ExternalErasureResult> {
        let count = 0;
        for (const user of input.users) {
            count += (await this.eraseUser(user)).count;
        }
        return { processor: this.processor, status: 'purged', count };
    }

    async eraseUser(user: ErasableUser): Promise<ExternalErasureResult> {
        const { error } = await this.resend
            .getClient()
            .contacts.remove({ email: user.email } as never);
        if (error && !/not.?found/i.test(`${error.name} ${error.message}`)) {
            throw new Error(
                `Resend contact removal failed: ${error.name} — ${error.message}`,
            );
        }
        return {
            processor: this.processor,
            status: 'purged',
            count: error ? 0 : 1,
        };
    }
}
