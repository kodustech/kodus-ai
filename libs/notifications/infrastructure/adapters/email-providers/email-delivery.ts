type Env = Record<string, string | undefined>;

/**
 * The transport the notification module sends email through: the same rule
 * as its EMAIL_PROVIDER_TOKEN factory.
 */
export function emailProviderName(env: Env = process.env): 'smtp' | 'resend' {
    return env.API_NOTIFICATION_EMAIL_PROVIDER === 'smtp' ? 'smtp' : 'resend';
}

/**
 * Whether this install can send email at all. Both providers boot without
 * credentials (self-hosted installs often have no SMTP), and a flow that
 * needs the person to open an email must know before it starts.
 */
export function isEmailDeliveryConfigured(env: Env = process.env): boolean {
    return emailProviderName(env) === 'smtp'
        ? !!env.API_SMTP_HOST?.trim()
        : !!env.RESEND_API_KEY?.trim();
}
