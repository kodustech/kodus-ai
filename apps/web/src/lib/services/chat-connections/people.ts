import {
    keepPreviousData,
    useMutation,
    useQuery,
    useQueryClient,
} from "@tanstack/react-query";
import { axiosAuthorized } from "src/core/utils/axios";
import { pathToApiUrl } from "src/core/utils/helpers";

import type { ChatPlatform } from "./platforms";

export type AccountSource = "git" | ChatPlatform;

export interface Account {
    id: string;
    name: string;
}

export interface PersonAccount {
    source: AccountSource;
    account: Account | null;
    /** They connected it, both have the same email, or an owner chose it. */
    knownBy?: "connected" | "email" | "chosen";
    /** Who it may be, by the name. Not used until someone confirms. */
    suggestion?: Account;
}

export interface Person {
    userId: string;
    name: string;
    email: string;
    accounts: PersonAccount[];
}

export interface People {
    sources: { source: AccountSource; unavailable: boolean }[];
    people: Person[];
}

const url = (path = "") => pathToApiUrl(`/notifications/people${path}`);
export const peopleKey = (teamId: string) => ["people", teamId];

export const usePeople = (teamId: string) =>
    useQuery<People, Error>({
        queryKey: peopleKey(teamId),
        enabled: Boolean(teamId),
        queryFn: async () => {
            const { data } = await axiosAuthorized.fetcher<{ data: People }>(
                url(),
                { params: { teamId } },
            );
            return data;
        },
    });

export const useAccounts = (
    teamId: string,
    source: AccountSource,
    name: string,
    enabled: boolean,
) =>
    useQuery<Account[], Error>({
        queryKey: ["people-accounts", teamId, source, name],
        enabled: enabled && Boolean(teamId),
        placeholderData: keepPreviousData,
        queryFn: async () => {
            const { data } = await axiosAuthorized.fetcher<{ data: Account[] }>(
                url("/accounts"),
                { params: { teamId, source, name } },
            );
            return data;
        },
    });

export interface AccountChoice {
    userId: string;
    source: AccountSource;
    /** Null: back to what Kodus finds out by itself. */
    accountId: string | null;
}

export const useChooseAccount = (teamId: string) => {
    const queryClient = useQueryClient();
    return useMutation<void, Error, AccountChoice>({
        mutationFn: async ({ userId, source, accountId }) => {
            const path = url(`/${userId}/accounts/${source}`);
            if (accountId) {
                await axiosAuthorized.put(path, { teamId, accountId });
            } else {
                await axiosAuthorized.deleted(path, { params: { teamId } });
            }
        },
        // Waited for, so the cell never shows the old one again.
        onSettled: () =>
            queryClient.invalidateQueries({ queryKey: peopleKey(teamId) }),
    });
};
