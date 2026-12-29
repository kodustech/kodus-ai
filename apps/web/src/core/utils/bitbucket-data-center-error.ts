import { isAxiosError } from "axios";

// What a Bitbucket Data Center form shows when the API refuses the setup. The
// response body is not echoed: it can carry the host's own text. A 400 is a
// refusal of what the user typed; anything else is ours or the network's.
export const bitbucketDataCenterErrorMessage = (error: unknown): string =>
    isAxiosError(error) && error.response?.status === 400
        ? "Could not connect to Bitbucket Data Center. Check the server URL and credentials, then try again."
        : "Could not confirm the Bitbucket Data Center connection. Please try again.";
