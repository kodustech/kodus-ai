import {
    ForbiddenException,
    ServiceUnavailableException,
} from '@nestjs/common';
import { z } from 'zod';

const profile = z.object({
    name: z.string().min(1),
    organizationId: z.string().min(1),
    teamId: z.string().min(1),
    platform: z.string().min(1),
    host: z.string().min(1),
    repositoryId: z.string().min(1),
    region: z.string().regex(/^[a-z]{2}-[a-z]+-\d+$/),
    roleArn: z.string().regex(/^arn:aws:iam::\d{12}:role\/[\w+=,.@/-]+$/),
    externalId: z.string().min(16),
    buckets: z
        .array(z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/))
        .min(1)
        .max(20),
});
export type CloudProfile = z.infer<typeof profile>;

export function checkProfile(
    name: string | undefined,
    org: { organizationId?: string; teamId?: string },
    repo: { id: string; platform: string; host: string },
    userId?: string,
) {
    if (!name) return;
    if (!userId)
        throw new ForbiddenException('Application scans require an owner.');
    if (name === 'repository') return;
    let profiles: CloudProfile[] = [];
    try {
        profiles = z
            .array(profile)
            .parse(JSON.parse(process.env.DEEP_SCAN_AWS_PROFILES || '[]'));
    } catch {
        throw new ServiceUnavailableException(
            'AWS environment configuration is invalid. Contact your administrator.',
        );
    }
    const matches = profiles.filter(
        (p) =>
            p.name === name &&
            p.organizationId === org.organizationId &&
            p.teamId === org.teamId &&
            p.repositoryId === repo.id &&
            p.host === repo.host &&
            p.platform === repo.platform,
    );
    if (
        matches.length !== 1 ||
        profiles.some(
            (p) =>
                p.organizationId !== org.organizationId &&
                p.externalId === matches[0].externalId,
        )
    )
        throw new ForbiddenException(
            'AWS environment unavailable for this repository.',
        );
    return matches[0];
}
