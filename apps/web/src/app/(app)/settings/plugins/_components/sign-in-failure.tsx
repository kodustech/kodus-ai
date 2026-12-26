import {
    signInReport,
    signInShort,
    type SignInReportInput,
} from "@services/security-scans/cloud-sign-in";

/** Why AWS refused the sign-in and the one thing to do; every check is one click away. */
export function SignInFailure(props: SignInReportInput) {
    const short = signInShort(props);
    if (!short) return <>{signInReport(props)}</>;
    return (
        <>
            {short}
            <details className="text-text-secondary mt-1">
                <summary className="cursor-pointer font-medium">
                    Details
                </summary>
                <span className="mt-1 block [overflow-wrap:anywhere]">
                    {signInReport(props)}
                </span>
            </details>
        </>
    );
}
