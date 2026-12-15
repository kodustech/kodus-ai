import { useQuery } from "@tanstack/react-query";
import { useAuth } from "src/core/providers/auth.provider";
import { axiosAuthorized } from "src/core/utils/axios";

import { securityScansPath } from "./fetch";

export const providers = {
    aws: "AWS",
    gcp: "Google Cloud",
    azure: "Microsoft Azure",
};
export type Provider = keyof typeof providers;
export type Connection = {
    id: string;
    name: string;
    provider: Provider;
    count: number;
    verified?: boolean;
};
export async function cloudRequest<T>(
    teamId: string,
    repositoryId: string,
    payload: Record<string, unknown>,
) {
    const res = await axiosAuthorized.post<{ data: T }>(
        securityScansPath() + "/cloud-connections",
        { teamId, repositoryId, ...payload },
    );
    return res.data;
}
export function useCloudConnections(
    teamId: string | undefined,
    repositoryId: string | undefined,
) {
    const { organizationId } = useAuth();
    return useQuery({
        queryKey: ["cloud-connections", organizationId, teamId, repositoryId],
        enabled: !!(organizationId && teamId && repositoryId),
        retry: false,
        queryFn: () =>
            cloudRequest<Connection[]>(teamId!, repositoryId!, {
                operation: "list",
            }),
    });
}
