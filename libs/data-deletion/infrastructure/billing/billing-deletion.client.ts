import { AxiosLicenseService } from '@libs/core/infrastructure/config/axios/microservices/license.axios';
import {
    BillingCloseResult,
    BillingDeletionPreview,
    IBillingDeletion,
} from '@libs/data-deletion/domain/contracts/billing-deletion.contract';

const key = (action: string, deletionId: string) => ({
    headers: { 'Idempotency-Key': `deletion-${action}:${deletionId}` },
});

/** The billing service's deletion routes (cloud). */
export class HttpBillingDeletion implements IBillingDeletion {
    constructor(
        private readonly http: Pick<
            AxiosLicenseService,
            'get' | 'post'
        > = new AxiosLicenseService(),
    ) {}

    async preview(organizationId: string): Promise<BillingDeletionPreview> {
        const data = await this.http.get<
            Omit<BillingDeletionPreview, 'applicable'>
        >(`organizations/${organizationId}/deletion-preview`);
        return { applicable: true, ...data };
    }

    async freeze(organizationId: string, deletionId: string): Promise<void> {
        const data = await this.http.post<{ frozen?: boolean }>(
            `organizations/${organizationId}/freeze`,
            { deletionId },
            key('freeze', deletionId),
        );
        if (data?.frozen !== true) {
            throw new Error('Billing freeze not confirmed');
        }
    }

    async close(
        organizationId: string,
        deletionId: string,
    ): Promise<BillingCloseResult> {
        return this.http.post<BillingCloseResult>(
            `organizations/${organizationId}/close`,
            { deletionId },
            key('close', deletionId),
        );
    }

    async purge(organizationId: string, deletionId: string): Promise<void> {
        await this.http.post(
            `organizations/${organizationId}/purge`,
            { deletionId },
            key('purge', deletionId),
        );
    }
}

/** Self-hosted: the license is a key, with no billing service behind it. */
export class SelfHostedBillingDeletion implements IBillingDeletion {
    async preview(): Promise<BillingDeletionPreview> {
        return { applicable: false, subscriptions: [], creditBalanceUsd: 0 };
    }

    async freeze(): Promise<void> {
        return;
    }

    async close(): Promise<BillingCloseResult> {
        return {
            done: true,
            subscriptions: [],
            pendingTopUps: 0,
            refundedTopUps: 0,
        };
    }

    async purge(): Promise<void> {
        return;
    }
}
