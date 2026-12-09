/**
 * The dashboard address the Runtime's PR comment and check link to (API_FRONTEND_URL). A PR is read on other machines,
 * so a loopback address (the .env default http://localhost:3000) is no link at all: it is dropped, with the reason,
 * and the comment goes out without links instead of with broken ones.
 */
export function dashboardBaseUrl(raw: string | undefined): { url: string; problem?: string } {
    const value = raw?.trim() ?? '';
    if (!value) return { url: '', problem: 'API_FRONTEND_URL is empty: Runtime comments go out without links to the Run' };
    let host: string;
    try {
        host = new URL(value).hostname.toLowerCase();
    } catch {
        return { url: '', problem: `API_FRONTEND_URL is not a URL (${value}): Runtime comments go out without links to the Run` };
    }
    if (host === 'localhost' || host.endsWith('.localhost') || host === '0.0.0.0' || host === '[::1]' || /^127\./.test(host)) {
        return {
            url: '',
            problem: `API_FRONTEND_URL is a loopback address (${value}): set it to the dashboard's public URL; Runtime comments go out without links to the Run`,
        };
    }
    return { url: value };
}
