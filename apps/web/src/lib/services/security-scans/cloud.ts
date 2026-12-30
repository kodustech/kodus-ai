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
/**
 * What a connection reads: storage settings, and on AWS threats (Security
 * Hub, GuardDuty), keys (what the account says about an access key a scan
 * found in the code) and governance (root user, password policy, standing
 * admin grants), instances (servers that accept IMDSv1) and activity (traces
 * of known attack agents), network (what is open to the internet) and access
 * (who else can get in, and whether anything records it).
 */
export type CloudModule =
    | "posture"
    | "threats"
    | "keys"
    | "governance"
    | "instances"
    | "activity"
    | "network"
    | "access";
export type Connection = {
    id: string;
    name: string;
    provider: Provider;
    count: number;
    verified?: boolean;
    /** The account, project or resource group it reads. */
    target?: string;
    /** The AWS region it is read in, when the API says. */
    region?: string;
    /** What to delete to remove the access: the role's name and the issuer URL. */
    roleName?: string;
    issuer?: string;
    /** When an unverified connection is removed. */
    expiresAt?: string;
    verifiedAt?: string;
    /** When the newest test or scan could not sign in; absent once one does. */
    signInFailedAt?: string;
    /** Enabled modules, and what the last test proved of them. */
    modules?: CloudModule[];
    active?: Partial<Record<CloudModule, boolean>>;
    /** Modules requested on a connected account, waiting for the cloud to grant them. */
    waiting?: CloudModule[];
    iac?:
        | { kind: "none" }
        | { kind: "terraform"; repositories: { id: string; path?: string }[] };
};
/** Connections belong to the team; a scan passes its repositoryId only to list them. */
export async function cloudRequest<T>(
    teamId: string,
    payload: Record<string, unknown>,
) {
    const res = await axiosAuthorized.post<{ data: T }>(
        securityScansPath() + "/cloud-connections",
        { teamId, ...payload },
    );
    return res.data;
}
export function useCloudConnections(
    teamId: string | undefined,
    repositoryId?: string,
) {
    const { organizationId } = useAuth();
    return useQuery({
        queryKey: ["cloud-connections", organizationId, teamId, repositoryId],
        enabled: !!(organizationId && teamId),
        retry: false,
        queryFn: () =>
            cloudRequest<Connection[]>(teamId!, {
                operation: "list",
                ...(repositoryId ? { repositoryId } : {}),
            }),
    });
}
/** One account check (cloud-account.ts on the API). Threat titles are the provider's text: render as plain text. */
export type AccountFinding = {
    module: CloudModule;
    severity: "critical" | "high" | "medium" | "low";
    title: string;
    resource: string;
    /** One setting on many buckets: the names, sorted. `resource` says how many. */
    resources?: string[];
    source: string;
    detail?: string;
    observedAt?: string;
    kind?: "threat" | "exposure" | "account" | "vulnerability" | "hygiene";
    /** Provider text and links: render as plain text, open links in a new tab. */
    fix?: { text?: string; url?: string; command?: string; then?: string };
    package?: string;
    fixedIn?: string;
    /** Where the resource is declared in the connection's Terraform. */
    code?: { repository: string; file: string; line: number; address: string };
};
export type AccountReport = {
    checkedAt: string;
    modules: Partial<Record<CloudModule, "read" | "denied" | "failed" | "off">>;
    findings: AccountFinding[];
    /** The region the account was read in. Older reports lack it. */
    region?: string;
    /** `checked` is buckets read in full. Older reports lack the rest. */
    posture?: {
        buckets: number;
        checked: number;
        notRead?: number;
        leftOut?: number;
        truncated: boolean;
        timedOut?: true;
        deniedChecks?: ("policy" | "encryption" | "versioning" | "logging")[];
    };
    threats?: {
        source: "Security Hub" | "GuardDuty" | "none";
        filter?: string;
        pages?: number;
        capped?: true;
        incomplete?: "error";
        hub?: "not-available";
    };
    instances?: { regions: number; notRead: string[]; capped?: true };
    activity?: { regions: string[]; days: number; capped?: true };
    network?: { regions: number; notRead: string[]; capped?: true };
    access?: {
        region: string;
        notRead: ("roles" | "people" | "alarms")[];
        capped?: true;
    };
    /** What a refused sign-in was made with and the closed detail of the answer. */
    signedWith?: import("./cloud-sign-in").SignedWith;
    signIn?: {
        error: string;
        cause?: import("./cloud-sign-in").SignInCause;
        stage?: "kodus" | "aws";
        retried?: true;
    };
    /** The connection's Terraform: files read, findings traced, partial read. */
    code?: { files: number; mapped: number; partial: boolean };
};
export type AccountCheck =
    | { status: "none" }
    | {
          status: "running" | "done" | "failed";
          startedAt: string;
          finishedAt?: string;
          report?: AccountReport;
          /** Why the last read failed: a closed category. Older checks lack it. */
          failure?: {
              cause: import("./cloud-sign-in").AccountCause;
              error?: string;
              region?: string;
              stage?: "kodus" | "aws";
              retried?: true;
              signedWith?: import("./cloud-sign-in").SignedWith;
          };
          /** `until`: when the team decides again; `expired` once it passed. */
          ignored?: {
              key: string;
              reason: string;
              by?: string;
              at: string;
              until?: string;
              expired?: boolean;
              history?: number;
          }[];
      };
