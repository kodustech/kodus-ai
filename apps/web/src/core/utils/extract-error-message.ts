import { toast } from "@components/ui/toaster/use-toast";
import { isAxiosError } from "axios";

const extractErrorMessage = (error: unknown): string | undefined => {
    if (!isAxiosError(error)) return;

    const data = error.response?.data as
        { message?: string | string[] } | undefined;

    if (Array.isArray(data?.message)) {
        return data.message.join(", ");
    }

    return data?.message;
};

// The API's own text for a request it rejected — it names the fix. A 500
// or a request that never got an answer has nothing the user can act on.
// 503 is included: the scan start names a down worker as something to retry.
export const extractRejectionMessage = (error: unknown): string | undefined => {
    if (!isAxiosError(error)) return;
    const status = error.response?.status;
    if (!status || (status >= 500 && status !== 503)) return;
    return extractErrorMessage(error);
};

// Why linking an integration failed. A refusal names something to fix in
// what the user typed, so it goes to the form, which waits for an edit. A fault
// or a request that got no answer goes to a toast and leaves the form ready to
// send the same details again.
export const reportIntegrationLinkError = (
    error: unknown,
    showRefusal: (message: string) => void,
) => {
    const status = isAxiosError(error) ? error.response?.status : undefined;
    const rejection = extractRejectionMessage(error);

    if (status && status < 500 && rejection) {
        showRefusal(rejection);
        return;
    }

    toast({
        variant: "warning",
        title: "We couldn't connect the integration",
        description: rejection ?? "Try again in a moment.",
    });
};

export const setIntegrationError = (
    error: unknown,
    setError: (value: { message: string }) => void,
) => {
    reportIntegrationLinkError(error, (message) => setError({ message }));
};
