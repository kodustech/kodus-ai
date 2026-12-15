import { isAxiosError } from "axios";
import { axiosAuthorized } from "src/core/utils/axios";

import { DATA_DELETION_PATHS } from ".";
import type {
    DeletionRefusalCode,
    OrganizationDeletionPreview,
    OrganizationDeletionRequestResult,
} from "./types";

export const getOrganizationDeletionPreview =
    async (): Promise<OrganizationDeletionPreview> => {
        const response = await axiosAuthorized.fetcher<{
            data: OrganizationDeletionPreview;
        }>(DATA_DELETION_PATHS.ORGANIZATION_PREVIEW);
        return response.data;
    };

export const requestOrganizationDeletion = async (
    confirmationName: string,
): Promise<OrganizationDeletionRequestResult> => {
    const response = await axiosAuthorized.post<{
        data: OrganizationDeletionRequestResult;
    }>(DATA_DELETION_PATHS.ORGANIZATION, { confirmationName });
    return response.data;
};

export const deleteOwnAccount = async (confirmationEmail: string) => {
    await axiosAuthorized.deleted(DATA_DELETION_PATHS.OWN_ACCOUNT, {
        data: { confirmationEmail },
    });
};

/** The API's refusal code and message, when the error carries them. */
export const deletionRefusalOf = (
    error: unknown,
): { code?: DeletionRefusalCode; message: string } => {
    if (isAxiosError(error)) {
        const body = error.response?.data as
            { code?: DeletionRefusalCode; message?: string } | undefined;
        if (body?.message) return { code: body.code, message: body.message };
    }
    return { message: "Something went wrong. Please try again." };
};
