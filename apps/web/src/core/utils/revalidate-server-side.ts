"use server";

import type { Route } from "next";
import { revalidatePath, updateTag } from "next/cache";

// A server action can be called by anyone who has its id; only a signed-in
// user's mutation clears the cache.
const signedIn = async () => {
    const { auth } = await import("src/core/config/auth");
    return !!(await auth())?.user;
};

export const revalidateServerSidePath = async (
    path: Route,
    type?: "layout" | "page",
) => {
    if (!(await signedIn())) return;
    revalidatePath(path, type);
};

// `updateTag`, not `revalidateTag`: every caller is a user-triggered mutation
// (team switch, onboarding finish) that must show fresh data on the next render.
// Next 16 turned `revalidateTag` into stale-while-revalidate and made the
// cacheLife profile a required second argument; `updateTag` keeps the previous
// expire-and-refresh-now semantics and is Server-Action only, which this is.
export const revalidateServerSideTag = async (tag: string) => {
    if (!(await signedIn())) return;
    updateTag(tag);
};
