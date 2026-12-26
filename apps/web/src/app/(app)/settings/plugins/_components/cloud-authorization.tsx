import { useState, type ReactNode } from "react";
import { Button, buttonVariants } from "@components/ui/button";
import { Input } from "@components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@components/ui/tabs";
import {
    providers,
    type CloudModule,
    type Provider,
} from "@services/security-scans/cloud";
import {
    Check,
    ChevronRight,
    Copy,
    Download,
    ExternalLink,
    LoaderCircle,
    Terminal,
} from "lucide-react";

import { moduleNames } from "./cloud-account-check";
import {
    awsDeployCommand,
    awsTerminalUrl,
    stackName,
} from "./cloud-deploy-command";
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
    /** Google Cloud only: the same access as the ZIP, as one line for Cloud Shell. */
    command?: string;
    project?: string;
    resourceGroup?: string;
    subscription?: string;
    /** What the grants let Kodus read. */
    modules?: CloudModule[];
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
    aws: "an administrator of this account",
    gcp: "someone who can manage access in this project",
    azure: "an Owner or User Access Administrator of this resource group",
};
/** The technical names, for whoever has to approve it. */
const creates = {
    aws: "An IAM OIDC identity provider and one role, capped by the AWS ReadOnlyAccess policy so it can never do more than read. Deploying it needs iam:CreateOpenIDConnectProvider, iam:CreateRole, iam:PutRolePolicy and iam:PutRolePermissionsBoundary.",
    gcp: "A workload identity pool and one or two custom roles with read permissions only, granted to Kodus alone. It turns on the IAM and Resource Manager APIs. Creating it needs Owner, or Workload Identity Pool Admin, Role Administrator, Project IAM Admin and Service Usage Admin.",
    azure: "A managed identity and a role assignment.",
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
function CopyText({
    label,
    text,
    variant = "helper",
    onCopy,
}: {
    label: string;
    text: string;
    variant?: "helper" | "primary";
    onCopy?: () => void;
}) {
    const [copied, setCopied] = useState(false);
    return (
        <Button
            size="sm"
            variant={variant}
            leftIcon={copied ? <Check /> : <Copy />}
            onClick={async () => {
                await navigator.clipboard.writeText(text);
                setCopied(true);
                onCopy?.();
                setTimeout(() => setCopied(false), 1500);
            }}>
            {copied ? "Copied" : label}
        </Button>
    );
}
/** A part most people never open. */
function More({ title, children }: { title: string; children: ReactNode }) {
    return (
        <details className="group/more border-t pt-3">
            <summary className="text-text-secondary hover:text-text-primary focus-visible:ring-ring flex w-fit cursor-pointer list-none items-center gap-1.5 rounded font-medium focus-visible:ring-2 [&::-webkit-details-marker]:hidden">
                <ChevronRight
                    aria-hidden
                    className="size-4 transition-transform group-open/more:rotate-90"
                />
                {title}
            </summary>
            <div className="space-y-3 pt-3">{children}</div>
        </details>
    );
}

const linkButton = buttonVariants({ variant: "helper", size: "sm" });

/** A numbered step: what to do, then its one control. */
function Step({
    n,
    title,
    children,
}: {
    n: number;
    title: ReactNode;
    children: ReactNode;
}) {
    return (
        <li className="flex gap-3">
            <span
                aria-hidden
                className="bg-card-lv3 grid size-5 shrink-0 place-items-center rounded-full text-xs">
                {n}
            </span>
            <div className="min-w-0 space-y-2">
                <p>{title}</p>
                {children}
            </div>
        </li>
    );
}

/** The console way, for who cannot use the terminal. */
function CloudFormationSteps({
    setup,
    deployed,
    onOpen,
}: {
    setup: Setup;
    deployed: boolean;
    onOpen: () => void;
}) {
    const stack = <strong className="break-all">{stackName(setup)}</strong>;
    const file = <strong className="break-all">{templateFile(setup)}</strong>;
    return (
        <>
            <ol className="text-text-secondary list-decimal space-y-1 pl-5 leading-5">
                <li>Download the template.</li>
                {deployed ? (
                    <>
                        <li>
                            Open the stack {stack}, choose Update, then “Replace
                            existing template” and upload {file}.
                        </li>
                        <li>
                            Keep the defaults, check the IAM acknowledgement and
                            submit.
                        </li>
                    </>
                ) : (
                    <>
                        <li>
                            In CloudFormation, choose “Upload a template file”
                            and select {file}.
                        </li>
                        <li>
                            Name the stack {stack}, keep the defaults, check the
                            IAM acknowledgement and submit.
                        </li>
                    </>
                )}
            </ol>
            <div className="flex flex-wrap gap-2">
                <Button
                    size="sm"
                    variant="helper"
                    leftIcon={<Download />}
                    onClick={() => download(setup)}>
                    Download template
                </Button>
                <a
                    href={
                        deployed && setup.region
                            ? `https://${setup.region}.console.aws.amazon.com/cloudformation/home?region=${setup.region}#/stacks?filteringText=${stackName(setup)}`
                            : setup.consoleUrl
                    }
                    onClick={onOpen}
                    target="_blank"
                    rel="noreferrer"
                    className={linkButton}>
                    Open CloudFormation <ExternalLink aria-hidden />
                </a>
            </div>
        </>
    );
}

/** One command to copy, and the cloud's own terminal to paste it in. */
function CommandSteps({
    command,
    terminal,
    terminalUrl,
    note,
    onOpen,
}: {
    command: string;
    terminal: string;
    terminalUrl: string;
    note: string;
    onOpen: () => void;
}) {
    return (
        <ol className="space-y-4">
            <Step n={1} title="Copy the command.">
                <CopyText
                    label="Copy command"
                    text={command}
                    variant="primary"
                    onCopy={onOpen}
                />
            </Step>
            <Step
                n={2}
                title={`Open the ${terminal} terminal, paste it and press Enter.`}>
                <a
                    href={terminalUrl}
                    onClick={onOpen}
                    target="_blank"
                    rel="noreferrer"
                    className={linkButton}>
                    Open {terminal} terminal <ExternalLink aria-hidden />
                </a>
                <p className="text-text-secondary text-xs leading-5">{note}</p>
            </Step>
        </ol>
    );
}

/** One command to paste; the ZIP for Infrastructure Manager is behind a line. */
function GoogleAuthorization({
    setup,
    onOpen,
}: {
    setup: Setup;
    onOpen: () => void;
}) {
    const upload = (
        <ConsoleAuthorization setup={setup} provider="gcp" onOpen={onOpen} />
    );
    if (!setup.command) return upload;
    return (
        <>
            <CommandSteps
                command={setup.command}
                terminal="Google Cloud"
                terminalUrl={
                    "https://console.cloud.google.com/?cloudshell=true&project=" +
                    setup.project
                }
                note="It opens in your browser, already signed in, and may ask you to authorize it. The command takes about a minute and only changes this project."
                onOpen={onOpen}
            />
            <More title="Other ways">
                <p className="text-text-secondary leading-5">
                    Terraform, by hand or with Infrastructure Manager:
                </p>
                {upload}
            </More>
        </>
    );
}

/** One command to paste; the console and Terraform are behind a line. */
function AwsAuthorization({
    setup,
    deployed,
    onOpen,
}: {
    setup: Setup;
    deployed: boolean;
    onOpen: () => void;
}) {
    const command = awsDeployCommand(setup);
    const upload = (
        <CloudFormationSteps
            setup={setup}
            deployed={deployed}
            onOpen={onOpen}
        />
    );
    return (
        <>
            {command ? (
                <CommandSteps
                    command={command}
                    terminal="AWS"
                    terminalUrl={awsTerminalUrl(setup.region)}
                    note="It opens in your browser, already signed in. In any other account the command does nothing."
                    onOpen={onOpen}
                />
            ) : (
                upload
            )}
            {(command || setup.terraform) && (
                <More title="Other ways">
                    <Tabs
                        defaultValue={command ? "cloudformation" : "terraform"}>
                        <TabsList>
                            {command && (
                                <TabsTrigger value="cloudformation">
                                    CloudFormation
                                </TabsTrigger>
                            )}
                            {setup.terraform && (
                                <TabsTrigger value="terraform">
                                    Terraform
                                </TabsTrigger>
                            )}
                        </TabsList>
                        {command && (
                            <TabsContent
                                value="cloudformation"
                                className="space-y-3 pt-3">
                                {upload}
                            </TabsContent>
                        )}
                        {setup.terraform && (
                            <TabsContent
                                value="terraform"
                                className="space-y-3 pt-3">
                                <p className="text-text-secondary leading-5">
                                    For an account you already manage with
                                    Terraform. Apply it, then test the
                                    connection.
                                </p>
                                <Code label="Terraform">{setup.terraform}</Code>
                                <CopyText
                                    label="Copy Terraform"
                                    text={setup.terraform}
                                />
                            </TabsContent>
                        )}
                    </Tabs>
                </More>
            )}
        </>
    );
}

const Code = ({ label, children }: { label: string; children: string }) => (
    <pre
        aria-label={label}
        tabIndex={0}
        className="bg-card-lv1 max-h-64 overflow-auto rounded-lg border p-3 text-xs">
        {children}
    </pre>
);

/** Google Cloud and Azure: the template goes in through their console. */
function ConsoleAuthorization({
    setup,
    provider,
    onOpen,
}: {
    setup: Setup;
    provider: "gcp" | "azure";
    onOpen: () => void;
}) {
    const [cli, setCli] = useState(false);
    const terminal = cliCommands(setup);
    return (
        <>
            <ol className="space-y-4">
                <Step n={1} title="Download the file.">
                    <Button
                        size="sm"
                        variant="helper"
                        leftIcon={<Download />}
                        onClick={() => download(setup)}>
                        Download{" "}
                        {provider === "gcp" ? "Terraform ZIP" : "template"}
                    </Button>
                </Step>
                {provider === "gcp" && (
                    <Step
                        n={2}
                        title={
                            <>
                                In project <strong>{setup.project}</strong>,
                                upload the ZIP to a private bucket and copy its
                                gs:// path.
                            </>
                        }>
                        <a
                            className={linkButton}
                            href={
                                "https://console.cloud.google.com/storage/browser?project=" +
                                setup.project
                            }
                            target="_blank"
                            rel="noreferrer">
                            Open Cloud Storage <ExternalLink aria-hidden />
                        </a>
                    </Step>
                )}
                <Step
                    n={provider === "gcp" ? 3 : 2}
                    title={
                        provider === "gcp" ? (
                            <>
                                Create a deployment from that path, with a
                                service account that can manage access.
                            </>
                        ) : (
                            <>
                                Choose “Build your own template in the editor”,
                                load the file and deploy it to resource group{" "}
                                <strong>{setup.resourceGroup}</strong> in
                                subscription{" "}
                                <span className="break-all">
                                    {setup.subscription}
                                </span>
                                . Then copy clientId from Outputs.
                            </>
                        )
                    }>
                    <a
                        href={setup.consoleUrl}
                        onClick={onOpen}
                        target="_blank"
                        rel="noreferrer"
                        className={linkButton}>
                        Open {names[provider]} <ExternalLink aria-hidden />
                    </a>
                </Step>
            </ol>
            {terminal && (
                <div className="space-y-3 border-t pt-3">
                    <button
                        type="button"
                        aria-expanded={cli}
                        className="text-text-secondary hover:text-text-primary flex items-center gap-2 font-medium"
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
                        </div>
                    )}
                </div>
            )}
        </>
    );
}

export function CloudAuthorization({
    setup,
    clientId,
    onClientId,
    onOpen,
    verified,
    deployed = false,
    waiting,
}: {
    setup: Setup;
    clientId: string;
    onClientId: (value: string) => void;
    /** The person went to the cloud to deploy it. */
    onOpen: () => void;
    verified: boolean;
    /** The stack exists already: the new template replaces it instead of creating one. */
    deployed?: boolean;
    /** Kodus is asking the cloud by itself, or gave up asking. */
    waiting?: "checking" | "stopped";
}) {
    const { provider, consoleUrl } = setup;
    if (!provider || !consoleUrl) return null;
    const cloud = providers[provider];
    return (
        <section className="space-y-4">
            <div className="space-y-2">
                <h3 className="text-base font-medium">
                    {deployed ? "Update the access" : "Give Kodus read access"}
                </h3>
                <p className="text-text-secondary leading-5">
                    {deployed
                        ? "This updates the read-only role you created for Kodus."
                        : "This creates a read-only role for Kodus. No access key is stored."}{" "}
                    You need to be {deployer[provider]}
                    {setup.account && (
                        <>
                            {" "}
                            (<strong>{setup.account}</strong>)
                        </>
                    )}
                    .
                </p>
                {!!setup.modules?.length && (
                    <p className="text-text-secondary leading-5">
                        Kodus will read:{" "}
                        {setup.modules
                            .map((m) => moduleNames[m].toLowerCase())
                            .join(", ")}
                        .
                    </p>
                )}
            </div>
            {provider === "aws" ? (
                <AwsAuthorization
                    setup={setup}
                    deployed={deployed}
                    onOpen={onOpen}
                />
            ) : provider === "gcp" ? (
                <GoogleAuthorization setup={setup} onOpen={onOpen} />
            ) : (
                <ConsoleAuthorization
                    setup={setup}
                    provider={provider}
                    onOpen={onOpen}
                />
            )}
            <More title="See exactly what it creates">
                <p className="text-text-secondary leading-5">
                    {creates[provider]}
                </p>
                {setup.template && (
                    <Code label="Template">
                        {JSON.stringify(setup.template, null, 2)}
                    </Code>
                )}
            </More>
            {provider === "azure" && !verified && (
                <label className="flex flex-col gap-2 font-medium">
                    Deployment client ID
                    <Input
                        size="md"
                        value={clientId}
                        placeholder="Paste clientId from Outputs"
                        onChange={(ev) => onClientId(ev.target.value.trim())}
                    />
                </label>
            )}
            {waiting && (
                <p
                    role="status"
                    className="bg-card-lv1 flex items-center gap-2 rounded-lg border p-3">
                    {waiting === "checking" ? (
                        <>
                            <LoaderCircle
                                aria-hidden
                                className="text-text-secondary size-4 shrink-0 animate-spin motion-reduce:animate-none"
                            />
                            Waiting for {cloud}. This updates by itself, usually
                            within a minute or two.
                        </>
                    ) : (
                        `Nothing from ${cloud} yet. Use Test connection to see why.`
                    )}
                </p>
            )}
            {!verified && (
                <p className="text-text-tertiary text-xs leading-5">
                    Not finished in 24 hours? Kodus removes this setup and you
                    start again.
                </p>
            )}
        </section>
    );
}
