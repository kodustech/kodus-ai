import { BadRequestException } from '@nestjs/common';

import { isSimpleEmailFormat } from '@libs/identity/domain/email-address';

/**
 * Shape checks for the email routes' input: a missing or non-string value is
 * a 400 before anything else runs.
 */
export function requireEmailInput(value: unknown): string {
    if (!isSimpleEmailFormat(value)) {
        throw new BadRequestException('A valid email is required');
    }
    return (value as string).trim();
}

export function requireTokenInput(value: unknown): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw new BadRequestException('A token is required');
    }
    return value.trim();
}

export function requirePasswordInput(value: unknown): string {
    if (typeof value !== 'string' || value.length === 0) {
        throw new BadRequestException('A password is required');
    }
    return value;
}
