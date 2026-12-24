import type { Metadata } from "next";

import { FinishClient } from "./page.client";

export const metadata: Metadata = {
    title: "Connecting Discord",
};

type Param = string | string[] | undefined;
const one = (value: Param) => (typeof value === "string" ? value : undefined);

/** Where Discord sends people back after they authorize us, or don't. */
export default async function DiscordReturnPage({
    searchParams,
}: {
    searchParams: Promise<{ state?: Param; code?: Param; error?: Param }>;
}) {
    const { state, code, error } = await searchParams;
    return (
        <FinishClient
            state={one(state)}
            code={one(code)}
            cancelled={one(error) === "access_denied"}
        />
    );
}
