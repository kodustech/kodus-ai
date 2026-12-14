/**
 * Whether this install can send email: the provider the notification module
 * picks (API_NOTIFICATION_EMAIL_PROVIDER, Resend by default) has what it needs
 * to send. Without it an email is dropped, so a flow that waits on one (an
 * address confirmation) must not be offered.
 */
export function isEmailDeliveryConfigured(
    env: Record<string, string | undefined> = process.env,
): boolean {
    const provider = (env.API_NOTIFICATION_EMAIL_PROVIDER || 'resend').trim();
    if (provider === 'smtp') {
        return !!env.API_SMTP_HOST?.trim();
    }
    return !!env.RESEND_API_KEY?.trim();
}
