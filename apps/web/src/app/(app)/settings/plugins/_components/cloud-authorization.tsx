import { Button, buttonVariants } from "@components/ui/button";
import { Input } from "@components/ui/input";
import type { Provider } from "@services/security-scans/cloud";
import { Download, ExternalLink } from "lucide-react";

export type Setup = {
    id: string;
    externalId?: string;
    provider?: Provider;
    consoleUrl?: string;
    template?: object;
    zip?: string;
    project?: string;
    resourceGroup?: string;
    subscription?: string;
};
const names = {
    aws: "CloudFormation",
    gcp: "Infrastructure Manager",
    azure: "Azure deployment",
};
function download(s: Setup) {
    const file = s.zip
        ? new Blob([Uint8Array.from(atob(s.zip), (c) => c.charCodeAt(0))], {
              type: "application/zip",
          })
        : new Blob([JSON.stringify(s.template, null, 2)], {
              type: "application/json",
          });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(file);
    a.download =
        "kodus-" +
        s.provider +
        "-" +
        s.id.slice(2, 10) +
        (s.zip ? ".zip" : ".json");
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
export function CloudAuthorization({
    setup,
    clientId,
    onClientId,
    onOpen,
    verified,
}: {
    setup: Setup;
    clientId: string;
    onClientId: (value: string) => void;
    onOpen: () => void;
    verified: boolean;
}) {
    const { provider, consoleUrl } = setup;
    if (!provider || !consoleUrl) return null;
    return (
        <section className="space-y-4">
            <div className="space-y-2">
                <h3 className="font-medium">Authorize versioning reads</h3>
                <p className="text-text-secondary leading-5">
                    Review the template before deploying. It creates a dedicated
                    identity and grants read access to storage settings for the
                    selected resources.
                </p>
                <Button
                    size="sm"
                    variant="helper"
                    leftIcon={<Download />}
                    onClick={() => download(setup)}>
                    Download {provider === "gcp" ? "Terraform ZIP" : "template"}
                </Button>
            </div>
            <div className="space-y-3 border-t pt-4">
                <h3 className="font-medium">Deploy in {names[provider]}</h3>
                <div className="text-text-secondary space-y-2 leading-5">
                    {provider === "aws" ? (
                        <p>
                            Choose “Upload a template file” and select the JSON.
                            Name the stack, review the IAM role and acknowledge
                            creation of named resources. Return when the stack
                            is complete.
                        </p>
                    ) : provider === "gcp" ? (
                        <>
                            <p>
                                In project <strong>{setup.project}</strong>,
                                upload the ZIP to a private{" "}
                                <a
                                    className="text-primary-light"
                                    href={
                                        "https://console.cloud.google.com/storage/browser?project=" +
                                        setup.project
                                    }
                                    target="_blank"
                                    rel="noreferrer">
                                    Cloud Storage bucket
                                </a>{" "}
                                and copy its gs:// path.
                            </p>
                            <p>
                                Create a deployment using that Cloud Storage
                                source. Select a deployment service account that
                                can configure federation, custom roles and
                                bucket IAM. Review and deploy, then return here.
                            </p>
                        </>
                    ) : (
                        <p>
                            Choose “Build your own template in the editor” and
                            load the JSON. Deploy to resource group{" "}
                            <strong>{setup.resourceGroup}</strong> in
                            subscription{" "}
                            <span className="break-all">
                                {setup.subscription}
                            </span>
                            . Copy the clientId from Outputs.
                        </p>
                    )}
                </div>
                <a
                    href={consoleUrl}
                    onClick={onOpen}
                    target="_blank"
                    rel="noreferrer"
                    className={buttonVariants({
                        variant: "helper",
                        size: "sm",
                    })}>
                    Open {names[provider]} <ExternalLink aria-hidden />
                </a>
            </div>
            {provider === "azure" && !verified && (
                <label className="flex flex-col gap-2">
                    Deployment client ID
                    <Input
                        size="md"
                        value={clientId}
                        placeholder="Paste clientId from Outputs"
                        onChange={(ev) => onClientId(ev.target.value.trim())}
                    />
                </label>
            )}
            {!verified && (
                <p className="text-text-secondary text-xs leading-5">
                    {provider === "azure"
                        ? "Kodus checks access when you paste the ID."
                        : "Kodus checks access when you return from the console."}{" "}
                    You can retry while permissions propagate.
                </p>
            )}
        </section>
    );
}
