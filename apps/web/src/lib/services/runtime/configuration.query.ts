import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { EnvironmentConfiguration } from "@libs/runtime/contracts/views/environment-configuration";
import { environmentConfigurationRequest } from "./api";

export function useEnvironmentConfiguration(id: string) {
    const key = ["runtime-environment-configuration", id];
    const client = useQueryClient();
    const [isPending, setPending] = useState(false);
    const query = useQuery({
        queryKey: key,
        refetchInterval: ({ state }) => {
            const setup = state.data?.setupStatus;
            return setup && !setup.failed && setup.active !== setup.requested
                ? 5_000
                : false;
        },
        queryFn: () =>
            environmentConfigurationRequest<EnvironmentConfiguration>(id),
    });
    // Passwords stay on the request stack and never enter React Query's mutation cache.
    async function save({
        path,
        method,
        body,
    }: {
        path: string;
        method: string;
        body: object;
    }) {
        setPending(true);
        try {
            await environmentConfigurationRequest(id, path, method, body);
            await client.invalidateQueries({ queryKey: key });
        } finally {
            setPending(false);
        }
    }
    return { query, save, isPending };
}
