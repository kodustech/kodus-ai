"use client";

import { useRouter } from "next/navigation";
import { toast } from "@components/ui/toaster/use-toast";
import type { Session } from "next-auth";
import type { JWT } from "next-auth/jwt";
import { SessionProvider, useSession } from "next-auth/react";

export const AuthProvider = (props: {
    children: React.PropsWithChildren["children"];
    session: Session | null;
}) => {
    return (
        <SessionProvider
            {...props}
            refetchInterval={0}
            refetchOnWindowFocus={false}
        />
    );
};

export const useAuth = () => {
    const router = useRouter();

    const { data, update } = useSession({
        required: true,
        onUnauthenticated: () => {
            toast({
                title: "You were disconnected",
                variant: "info",
            });
            router.replace("/sign-out");
        },
    });

    const refreshToken = data?.user.refreshToken!;

    return {
        role: data?.user.role!,
        email: data?.user.email!,
        emailVerified: data?.user.emailVerified,
        emailVerificationRequired: data?.user.emailVerificationRequired,
        userId: data?.user.userId!,
        status: data?.user.status!,
        accessToken: data?.user.accessToken!,
        refreshToken,
        organizationId: data?.user.organizationId,
        // The server refreshes with the refresh token in the session cookie;
        // nothing the browser sends on update() is trusted (see auth.ts).
        refreshAccessTokens: async () => {
            const updatedToken = await update({});

            return updatedToken;
        },
    } satisfies Partial<JWT>;
};
