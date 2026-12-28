/**
 * Standard email format validation and domain extraction shared across
 * sign-up, onboarding, and auto-join settings.
 *
 * Accepts standard single-@ addresses without quotes or interior whitespace
 * (such as `jane.doe+tag@sub.corp.co.uk`) and extracts the lowercase domain.
 */
const SIMPLE_EMAIL_SHAPE = /^[^\s"@]+@[^\s"@]+\.[^\s"@]+$/;

export function isSimpleEmailFormat(value: unknown): boolean {
    if (typeof value !== 'string') {
        return false;
    }
    return SIMPLE_EMAIL_SHAPE.test(value.trim());
}

export function extractEmailDomain(email: unknown): string | null {
    if (typeof email !== 'string') {
        return null;
    }

    const trimmed = email.trim();
    if (!trimmed || /[\s"]/.test(trimmed)) {
        return null;
    }

    const parts = trimmed.split('@');
    if (parts.length !== 2) {
        return null;
    }

    const [local, domain] = parts;
    if (!local || !domain) {
        return null;
    }

    return domain.toLowerCase();
}
