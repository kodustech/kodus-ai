"use client";

import { useState } from "react";
import type { Provider } from "@services/security-scans/cloud";
import { Check, Copy, ExternalLink } from "lucide-react";

/** Regions a stack can be created in; the API accepts `xx-name-N`. */
export const awsRegions = [
    "us-east-1",
    "us-east-2",
    "us-west-1",
    "us-west-2",
    "ca-central-1",
    "ca-west-1",
    "mx-central-1",
    "sa-east-1",
    "eu-west-1",
    "eu-west-2",
    "eu-west-3",
    "eu-central-1",
    "eu-central-2",
    "eu-north-1",
    "eu-south-1",
    "eu-south-2",
    "il-central-1",
    "me-south-1",
    "me-central-1",
    "af-south-1",
    "ap-east-1",
    "ap-south-1",
    "ap-south-2",
    "ap-northeast-1",
    "ap-northeast-2",
    "ap-northeast-3",
    "ap-southeast-1",
    "ap-southeast-2",
    "ap-southeast-3",
    "ap-southeast-4",
    "ap-southeast-5",
    "ap-southeast-7",
];

type Help = {
    text: string;
    link?: { href: string; label: string };
    command?: string;
};

/** Where each value lives, so nobody has to hunt for it in the console. */
export const fieldHelp: Record<Provider, Record<string, Help>> = {
    aws: {
        region: {
            text: "Where the CloudFormation stack is created. The IAM role it creates works for buckets in any region.",
        },
        accountId: {
            text: "12 digits, in the account menu at the top right of the AWS console. Or run:",
            command:
                "aws sts get-caller-identity --query Account --output text",
        },
        buckets: {
            text: "Bucket names only, not ARNs or s3:// paths.",
            link: {
                href: "https://s3.console.aws.amazon.com/s3/buckets",
                label: "Open the S3 bucket list",
            },
            command:
                "aws s3api list-buckets --query 'Buckets[].Name' --output text",
        },
    },
    gcp: {
        projectNumber: {
            text: "Numeric, on the project dashboard next to the Project ID. Both come from:",
            command:
                "gcloud projects list --format='table(projectId,projectNumber)'",
        },
        projectId: {
            text: "The project the buckets belong to.",
            link: {
                href: "https://console.cloud.google.com/home/dashboard",
                label: "Open the project dashboard",
            },
        },
        buckets: {
            text: "Bucket names only, without gs://.",
            link: {
                href: "https://console.cloud.google.com/storage/browser",
                label: "Open Cloud Storage",
            },
            command: "gcloud storage buckets list --format='value(name)'",
        },
    },
    azure: {
        tenantId: {
            text: "Tenant and subscription of the storage accounts. Both come from:",
            command:
                "az account show --query '{tenant:tenantId, subscription:id}' --output table",
        },
        subscriptionId: {
            text: "A GUID, on the Subscriptions page of the portal.",
            link: {
                href: "https://portal.azure.com/#view/Microsoft_Azure_Billing/SubscriptionsBladeV2",
                label: "Open Subscriptions",
            },
        },
        resourceGroup: {
            text: "Where Kodus's managed identity is created. Any group in that subscription works.",
            command: "az group list --query '[].name' --output tsv",
        },
        buckets: {
            text: "Storage account names: 3 to 24 lowercase letters and digits.",
            command: "az storage account list --query '[].name' --output tsv",
        },
    },
};

/** Mirrors the API's rules, so a bad name is caught before the request. */
export function invalidBuckets(provider: Provider, names: string[]) {
    const rule =
        provider === "azure"
            ? /^[a-z0-9]{3,24}$/
            : /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
    if (names.length > 20) return "Up to 20 names.";
    const bad = names.filter((n) => !rule.test(n) || n.includes(".."));
    return bad.length
        ? "Not a valid name: " +
              bad.join(", ") +
              (provider === "azure"
                  ? ". Use lowercase letters and digits only."
                  : ". Use the bucket name only, in lowercase.")
        : undefined;
}

export function CommandLine({ command }: { command: string }) {
    const [copied, setCopied] = useState(false);
    return (
        <div className="bg-card-lv2 flex items-start gap-2 rounded-md border px-3 py-2">
            <code className="min-w-0 flex-1 font-mono text-xs leading-5 break-all whitespace-pre-wrap">
                {command}
            </code>
            <button
                type="button"
                aria-label="Copy command"
                className="text-text-secondary hover:text-text-primary shrink-0 p-0.5"
                onClick={async () => {
                    await navigator.clipboard.writeText(command);
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1500);
                }}>
                {copied ? <Check size={14} /> : <Copy size={14} />}
            </button>
        </div>
    );
}

export function FieldHelp({ id, help }: { id: string; help?: Help }) {
    if (!help) return null;
    return (
        <div
            id={id}
            className="text-text-secondary space-y-2 text-xs leading-5 font-normal">
            <p>
                {help.text}
                {help.link && (
                    <>
                        {" "}
                        <a
                            className="text-primary-light inline-flex items-center gap-1"
                            href={help.link.href}
                            target="_blank"
                            rel="noreferrer">
                            {help.link.label}
                            <ExternalLink size={12} aria-hidden />
                        </a>
                    </>
                )}
            </p>
            {help.command && <CommandLine command={help.command} />}
        </div>
    );
}
