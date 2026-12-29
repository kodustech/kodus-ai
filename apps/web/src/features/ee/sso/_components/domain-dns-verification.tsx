"use client";

import { useEffect, useState } from "react";
import { Button } from "@components/ui/button";
import { toast } from "@components/ui/toaster/use-toast";
import {
    checkSSODomainVerification,
    requestSSODomainVerification,
} from "@services/ssoConfig/fetch";
import { SSODomainDnsRecord } from "src/lib/auth/types";

const NOT_VERIFIED_MESSAGE = {
    not_found:
        "We could not find the record yet. DNS changes can take from a few minutes to a few hours to show up. You can close this window and verify later: the record stays the same.",
    other_value:
        "We found a _kodus-verification record, but with another value. Check that the whole value was copied, with nothing added around it.",
    lookup_failed:
        "We could not query the DNS right now. Try again in a moment.",
} as const;

const DNS_HELP_LINKS = [
    {
        label: "Cloudflare",
        href: "https://developers.cloudflare.com/dns/manage-dns-records/how-to/create-dns-records/",
    },
    {
        label: "Amazon Route 53",
        href: "https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resource-record-sets-creating.html",
    },
    {
        label: "GoDaddy",
        href: "https://www.godaddy.com/help/add-a-txt-record-19232",
    },
    {
        label: "Azure DNS",
        href: "https://learn.microsoft.com/azure/dns/dns-operations-recordsets-portal",
    },
];

const instructionsForIT = (domain: string, record: SSODomainDnsRecord) =>
    [
        `Please add this DNS record to ${domain}. Kodus uses it to confirm that our organization controls the domain before we turn on single sign-on.`,
        "",
        `Type: ${record.type}`,
        `Name: ${record.name}`,
        `  (some DNS providers add the domain by themselves: there, enter only "${record.name.split(".")[0]}")`,
        `Value: ${record.value}`,
        "",
        "Please keep the record published after the domain is verified.",
    ].join("\n");

const copy = async (text: string, what: string) => {
    try {
        await navigator.clipboard.writeText(text);
        toast({ title: `${what} copied`, variant: "success" });
    } catch {
        toast({
            title: `Could not copy the ${what.toLowerCase()}`,
            description: "Select the text and copy it by hand.",
            variant: "danger",
        });
    }
};

const RecordField = ({
    label,
    value,
    hint,
}: {
    label: string;
    value: string;
    hint?: string;
}) => (
    <div className="space-y-1">
        <div className="text-text-secondary text-xs font-semibold">{label}</div>
        <div className="flex items-center gap-2">
            <code className="bg-card-lv2 min-w-0 flex-1 rounded px-2 py-1.5 text-xs break-all">
                {value}
            </code>
            <Button
                type="button"
                size="xs"
                variant="helper"
                onClick={() => copy(value, label)}>
                Copy
            </Button>
        </div>
        {hint && <div className="text-text-tertiary text-xs">{hint}</div>}
    </div>
);

/**
 * Cloud: a domain is verified by a TXT record its owner publishes in DNS.
 * Shows the record to publish, a text to hand to whoever runs the DNS, and
 * checks the DNS on request.
 */
export const DomainDnsVerification = ({
    domain,
    onVerified,
    onClose,
}: {
    domain: string;
    onVerified: (verifiedAt: string) => void;
    onClose: () => void;
}) => {
    const [record, setRecord] = useState<SSODomainDnsRecord | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [isChecking, setIsChecking] = useState(false);
    const [notVerified, setNotVerified] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        setRecord(null);
        setLoadError(null);
        setNotVerified(null);
        requestSSODomainVerification({
            domain,
            contactEmail: "",
            organizationName: "",
        })
            .then((result) => {
                if (cancelled) return;
                if (result?.record) setRecord(result.record);
                else setLoadError("Could not load the record to publish.");
            })
            .catch((error: any) => {
                if (cancelled) return;
                setLoadError(
                    error?.response?.data?.message ||
                        "Could not load the record to publish.",
                );
            });
        return () => {
            cancelled = true;
        };
    }, [domain]);

    const verifyNow = async () => {
        setIsChecking(true);
        setNotVerified(null);
        try {
            const result = await checkSSODomainVerification(domain);
            if (result.verified) {
                onVerified(result.verifiedAt);
                toast({
                    title: "Domain verified",
                    description: `${domain} is now verified for SSO.`,
                    variant: "success",
                });
                onClose();
                return;
            }
            setNotVerified(NOT_VERIFIED_MESSAGE[result.reason]);
        } catch (error: any) {
            setNotVerified(
                error?.response?.data?.message ||
                    NOT_VERIFIED_MESSAGE.lookup_failed,
            );
        } finally {
            setIsChecking(false);
        }
    };

    if (loadError) {
        return <p className="text-danger text-sm">{loadError}</p>;
    }

    if (!record) {
        return <p className="text-text-secondary text-sm">Loading…</p>;
    }

    const shortName = record.name.split(".")[0];

    return (
        <div className="space-y-4">
            <ol className="text-text-secondary list-decimal space-y-1 pl-5 text-sm">
                <li>
                    In the DNS settings of <strong>{domain}</strong>, add the
                    record below. If you do not manage the DNS, send the
                    instructions to whoever does.
                </li>
                <li>Click Verify now. Keep the record published afterwards.</li>
            </ol>

            <div className="space-y-3">
                <RecordField label="Type" value={record.type} />
                <RecordField
                    label="Name"
                    value={record.name}
                    hint={`Some DNS providers add the domain by themselves: there, enter only "${shortName}".`}
                />
                <RecordField label="Value" value={record.value} />
            </div>

            <div className="text-text-tertiary text-xs">
                How to add a TXT record:{" "}
                {DNS_HELP_LINKS.map((link, index) => (
                    <span key={link.href}>
                        {index > 0 && " · "}
                        <a
                            className="underline"
                            href={link.href}
                            target="_blank"
                            rel="noopener noreferrer">
                            {link.label}
                        </a>
                    </span>
                ))}
            </div>

            {notVerified && (
                <p className="text-warning text-sm" role="status">
                    {notVerified}
                </p>
            )}

            <div className="flex flex-wrap justify-end gap-2">
                <Button
                    type="button"
                    variant="helper"
                    size="md"
                    onClick={() =>
                        copy(instructionsForIT(domain, record), "Instructions")
                    }>
                    Copy instructions for your IT team
                </Button>
                <Button
                    type="button"
                    variant="primary"
                    size="md"
                    loading={isChecking}
                    disabled={isChecking}
                    onClick={verifyNow}>
                    Verify now
                </Button>
            </div>
        </div>
    );
};
