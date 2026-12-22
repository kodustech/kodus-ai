import { useState } from "react";
import { Button, buttonVariants } from "@components/ui/button";
import { Input } from "@components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@components/ui/tabs";
import type { Provider } from "@services/security-scans/cloud";
import { Check, Copy, Download, ExternalLink, Terminal } from "lucide-react";

import { CommandLine } from "./cloud-field-help";

export type Setup = {
    id: string;
    provider?: Provider;
    consoleUrl?: string;
    region?: string;
    account?: string;
    template?: object;
    /** AWS only: the same role as the template, for people who manage the account with Terraform. */
    terraform?: string;
    zip?: string;
    project?: string;
    resourceGroup?: string;
    subscription?: string;
    /** What an edit changed: added modules wait for the stack update on a connected account. */
    change?: {
        added: string[];
        removed: string[];
        waiting: string[];
        deploy: boolean;
    };
};
const names = {
    aws: "CloudFormation",
    gcp: "Infrastructure Manager",
    azure: "Azure deployment",
};
/** Who can deploy it: the template creates identities and grants, which ordinary users cannot. */
const deployer = {
    aws: "Deploy it signed in as an administrator of this account. It lets Kodus sign in without a stored key and gives it a read-only role, capped by the AWS ReadOnlyAccess policy so it can never do more than read; nothing else changes. (It creates an IAM OIDC identity provider and a role: iam:CreateOpenIDConnectProvider, iam:CreateRole, iam:PutRolePolicy, iam:PutRolePermissionsBoundary.)",
    gcp: "Deploy it signed in as someone who can manage access in this project. It lets Kodus sign in without a stored key and gives it a read-only role. (It creates a workload identity pool, a custom role and IAM bindings.)",
    azure: "Deploy it signed in as an Owner or User Access Administrator of this resource group. It gives Kodus its own read-only identity, with no stored key. (It creates a managed identity and a role assignment.)",
};
function templateFile(s: Setup) {
    return (
        "kodus-" +
        s.provider +
        "-" +
        s.id.slice(2, 10) +
        (s.zip ? ".zip" : ".json")
    );
}
/** The same template, deployed with the person's own credentials on their machine. */
function cliCommands(s: Setup) {
    const file = templateFile(s);
    if (s.provider === "aws" && s.region && s.account)
        return {
            intro:
                "With credentials for account " +
                s.account +
                " that can create IAM roles and OIDC providers. The first command must print that account. Change the path if your browser did not save the template to Downloads.",
            commands: [
                "aws sts get-caller-identity --query Account --output text",
                "aws cloudformation deploy --region " +
                    s.region +
                    " --stack-name kodus-" +
                    s.id.slice(2, 22) +
                    " --template-file ~/Downloads/" +
                    file +
                    " --capabilities CAPABILITY_NAMED_IAM",
            ],
            outro: "Then select Test connection.",
        };
    if (s.provider === "azure" && s.subscription && s.resourceGroup)
        return {
            intro: "Signed in with az login as someone who can assign roles on the resource group. Change the path if your browser did not save the template to Downloads. It prints the client ID to paste below.",
            commands: [
                "az deployment group create --subscription " +
                    s.subscription +
                    " --resource-group " +
                    s.resourceGroup +
                    " --template-file ~/Downloads/" +
                    file +
                    " --query properties.outputs.clientId.value --output tsv",
            ],
        };
    return undefined;
}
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
    a.download = templateFile(s);
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
/** The same text as a file, copied to the clipboard on a click. */
function CopyText({ label, text }: { label: string; text: string }) {
    const [copied, setCopied] = useState(false);
    return (
        <Button
            size="sm"
            variant="helper"
            leftIcon={copied ? <Check /> : <Copy />}
            onClick={async () => {
                await navigator.clipboard.writeText(text);
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
            }}>
            {copied ? "Copied" : label}
        </Button>
    );
}
export function CloudAuthorization({
    setup,
    clientId,
    onClientId,
    onOpen,
    verified,
    deployed = false,
}: {
    setup: Setup;
    clientId: string;
    onClientId: (value: string) => void;
    onOpen: () => void;
    verified: boolean;
    /** The stack exists already: the new template replaces it instead of creating one. */
    deployed?: boolean;
}) {
    const [cli, setCli] = useState(false);
    const [tool, setTool] = useState("cloudformation");
    const { provider, consoleUrl } = setup;
    // Terraform users skip the CloudFormation steps below.
    const stackSteps = tool === "terraform" ? "hidden" : "";
    if (!provider || !consoleUrl) return null;
    const terminal = cliCommands(setup);
    const stack = "kodus-" + setup.id.slice(2, 22);
    const consoleLink =
        deployed && provider === "aws" && setup.region
            ? "https://" +
              setup.region +
              ".console.aws.amazon.com/cloudformation/home?region=" +
              setup.region +
              "#/stacks?filteringText=" +
              stack
            : consoleUrl;
    return (
        <section className="space-y-4">
            <div className="space-y-2">
                <h3 className="font-medium">
                    {deployed ? "Update the grants" : "Authorize read access"}
                </h3>
                <p className="text-text-secondary leading-5">
                    Review the template before deploying. It creates a dedicated
                    identity and grants read access to storage settings for the
                    selected resources.
                </p>
                <p className="text-text-secondary leading-5">
                    {deployer[provider]}
                </p>
                {provider === "aws" && setup.terraform ? (
                    <Tabs value={tool} onValueChange={setTool}>
                        <TabsList>
                            <TabsTrigger value="cloudformation">
                                CloudFormation
                            </TabsTrigger>
                            <TabsTrigger value="terraform">
                                Terraform
                            </TabsTrigger>
                        </TabsList>
                        <TabsContent
                            value="cloudformation"
                            className="flex flex-wrap gap-2 pt-2">
                            <Button
                                size="sm"
                                variant="helper"
                                leftIcon={<Download />}
                                onClick={() => download(setup)}>
                                Download template
                            </Button>
                            <CopyText
                                label="Copy template"
                                text={JSON.stringify(setup.template, null, 2)}
                            />
                        </TabsContent>
                        <TabsContent
                            value="terraform"
                            className="space-y-2 pt-2">
                            <p className="text-text-secondary leading-5">
                                Use this if you manage your AWS account with
                                Terraform, so a second stack does not own the
                                same role.
                            </p>
                            <pre
                                aria-label="Terraform"
                                className="bg-card-lv1 max-h-64 overflow-auto rounded-lg border p-3 text-xs">
                                {setup.terraform}
                            </pre>
                            <CopyText
                                label="Copy Terraform"
                                text={setup.terraform}
                            />
                        </TabsContent>
                    </Tabs>
                ) : (
                    <Button
                        size="sm"
                        variant="helper"
                        leftIcon={<Download />}
                        onClick={() => download(setup)}>
                        Download{" "}
                        {provider === "gcp" ? "Terraform ZIP" : "template"}
                    </Button>
                )}
            </div>
            <div className={`space-y-3 border-t pt-4 ${stackSteps}`}>
                <h3 className="font-medium">Deploy in {names[provider]}</h3>
                <div className="text-text-secondary space-y-2 leading-5">
                    {provider === "aws" && deployed ? (
                        <ol className="list-decimal space-y-1 pl-5">
                            <li>
                                Sign in to account{" "}
                                <strong>{setup.account}</strong> and open the
                                stack{" "}
                                <strong className="break-all">{stack}</strong>{" "}
                                below.
                            </li>
                            <li>
                                Choose Update, then “Replace existing template”
                                and upload{" "}
                                <strong className="break-all">
                                    {templateFile(setup)}
                                </strong>
                                .
                            </li>
                            <li>
                                Keep the defaults, check “I acknowledge that AWS
                                CloudFormation might create IAM resources with
                                custom names” and submit.
                            </li>
                            <li>
                                Come back when the stack shows UPDATE_COMPLETE,
                                then test the connection.
                            </li>
                        </ol>
                    ) : provider === "aws" ? (
                        <ol className="list-decimal space-y-1 pl-5">
                            <li>
                                Sign in to account{" "}
                                <strong>{setup.account}</strong> and open
                                CloudFormation below.
                            </li>
                            <li>
                                Choose “Upload a template file” and select{" "}
                                <strong className="break-all">
                                    {templateFile(setup)}
                                </strong>
                                .
                            </li>
                            <li>
                                Name the stack{" "}
                                <strong className="break-all">{stack}</strong>{" "}
                                and keep the defaults on the next pages.
                            </li>
                            <li>
                                Check “I acknowledge that AWS CloudFormation
                                might create IAM resources with custom names”
                                and submit.
                            </li>
                            <li>
                                Come back when the stack shows CREATE_COMPLETE,
                                usually under a minute.
                            </li>
                        </ol>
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
                    href={consoleLink}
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
            {terminal && (
                <div className={`space-y-3 border-t pt-4 ${stackSteps}`}>
                    <button
                        type="button"
                        aria-expanded={cli}
                        className="text-primary-light flex items-center gap-2 font-medium"
                        onClick={() => setCli(!cli)}>
                        <Terminal size={14} aria-hidden />
                        Prefer the command line?
                    </button>
                    {cli && (
                        <div className="text-text-secondary space-y-2 leading-5">
                            <p>{terminal.intro}</p>
                            {terminal.commands.map((command) => (
                                <CommandLine key={command} command={command} />
                            ))}
                            {terminal.outro && <p>{terminal.outro}</p>}
                        </div>
                    )}
                </div>
            )}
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
                    You can retry while permissions propagate. Finish within 24
                    hours: Kodus removes unverified connections, and their
                    signing keys, after that.
                </p>
            )}
        </section>
    );
}
