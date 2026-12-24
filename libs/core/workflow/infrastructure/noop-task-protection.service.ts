import { Injectable } from '@nestjs/common';
import { ITaskProtectionService } from '../domain/contracts/task-protection.service.contract';

@Injectable()
export class NoOpTaskProtectionService implements ITaskProtectionService {
    async protectTask(expiresInMinutes: number): Promise<void> {
        // No-op for non-cloud environments
    }

    async unprotectTask(): Promise<void> {
        // No-op for non-cloud environments
    }
}
