"use client";

import { getOrganizationDeletionPreview } from "@services/data-deletion/fetch";
import { useQuery } from "@tanstack/react-query";

export const useDeletionPreview = () =>
    useQuery({
        queryKey: ["organization-deletion-preview"],
        queryFn: getOrganizationDeletionPreview,
        staleTime: 30_000,
    });
