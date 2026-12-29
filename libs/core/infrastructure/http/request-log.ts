import * as volleyball from 'volleyball';

// Query parameters whose value is a credential. Azure DevOps service hooks,
// for one, carry the repository's webhook token in the URL.
const CREDENTIAL_PARAM =
    /token|secret|password|signature|api[-_]?key|^key$|^code$|^sig$/i;

/** The line with the value of every credential query parameter masked. */
export function redactCredentialParams(line: string): string {
    return line.replace(
        /([?&])([^=&\s]+)=([^&\s]*)/g,
        (match, separator: string, name: string) =>
            CREDENTIAL_PARAM.test(name)
                ? `${separator}${name}=[REDACTED]`
                : match,
    );
}

/**
 * The request logger every HTTP app uses: one line per request and
 * response, as before, with credentials in the query string masked.
 */
export function requestLogger(
    write: (line: string) => void = (line) => process.stdout.write(line + '\n'),
) {
    return volleyball.custom({
        debug: (line: string) => write(redactCredentialParams(line)),
    });
}
