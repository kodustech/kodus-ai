"use server";

import { canAccess } from "@services/permissions/fetch";
import { Action, ResourceType } from "@services/permissions/types";
import axios from "axios";
import { MetadataReader } from "passport-saml-metadata";
import { useAgent } from "request-filtering-agent";
import { isSelfHosted } from "src/core/utils/self-hosted";

import { metadataAddressFilter } from "./metadata-address-filter";

/** How long the identity provider has to answer. */
const METADATA_TIMEOUT_MS = 10_000;

/** How many times the identity provider may point to another address. */
const METADATA_MAX_REDIRECTS = 3;

const messageOf = (error: unknown) =>
    error instanceof Error ? error.message : String(error);

/**
 * The SSO configuration is saved by a caller who can create organization
 * settings; its helpers answer to the same callers. No answer reads as no.
 */
const assertCanConfigureSso = async () => {
    const result: unknown = await canAccess(
        ResourceType.OrganizationSettings,
        Action.Create,
    ).catch(() => false);
    const allowed =
        result === true ||
        (typeof result === "object" &&
            result !== null &&
            (result as { canAccess?: unknown }).canAccess === true);
    if (!allowed) throw new Error("FORBIDDEN");
};

const readMetadata = (fileContent: string) => {
    try {
        const metadata = new MetadataReader(fileContent);
        return {
            idpIssuer: metadata.entityId,
            entryPoint: metadata.identityProviderUrl,
            cert: metadata.signingCert,
            identifierFormat: metadata.identifierFormat,
            success: true,
        };
    } catch (error) {
        console.error("Metadata parse error:", messageOf(error));
        return { success: false, error: "Failed to parse metadata file" };
    }
};

export async function parseMetadataFromFile(fileContent: string) {
    await assertCanConfigureSso();

    return readMetadata(fileContent);
}

export async function fetchAndParseMetadata(url: string) {
    if (!url) throw new Error("URL is required");
    await assertCanConfigureSso();

    try {
        const parsedUrl = new URL(url);
        if (!["http:", "https:"].includes(parsedUrl.protocol)) {
            throw new Error("URL must use http or https protocol");
        }

        const filter = metadataAddressFilter(isSelfHosted);
        const response = await axios.get(url, {
            httpAgent: useAgent("http://metadata", filter),
            httpsAgent: useAgent("https://metadata", filter),
            // An identity provider may move its metadata (http to https, a
            // vanity address). Each hop dials through the same filter, so
            // every address it points to is judged like the first.
            maxRedirects: METADATA_MAX_REDIRECTS,
            beforeRedirect: (options: { protocol?: string }) => {
                if (!["http:", "https:"].includes(options.protocol ?? "")) {
                    throw new Error("Redirect must use http or https protocol");
                }
            },
            timeout: METADATA_TIMEOUT_MS,
            responseType: "text",
            transitional: {
                silentJSONParsing: false,
                forcedJSONParsing: false,
            },
        });

        if (response.status < 200 || response.status >= 300) {
            throw new Error(`Failed to fetch metadata: ${response.statusText}`);
        }

        const rawMetadata = (await response.data) as string;
        return readMetadata(rawMetadata);
    } catch (error) {
        console.error("Metadata fetch error:", messageOf(error));
        return { success: false, error: "Failed to fetch metadata" };
    }
}
