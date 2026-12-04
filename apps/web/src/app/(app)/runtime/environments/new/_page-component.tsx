"use client";

import { useState } from "react";
import NextLink from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@components/ui/dialog";
import { Heading } from "@components/ui/heading";
import { Input } from "@components/ui/input";
import { Label } from "@components/ui/label";
import { Page } from "@components/ui/page";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";
import { Switch } from "@components/ui/switch";
import { toast } from "@components/ui/toaster/use-toast";
import {
    Tooltip,
    TooltipContent,
    TooltipTrigger,
} from "@components/ui/tooltip";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { approveEgressHost } from "@services/runtime/api";
import { shortRepositoryName } from "@services/runtime/format";
import { environmentHref } from "@services/runtime/model/environment";
import { defaultRepositoryAlias } from "@services/runtime/model/environment-repositories";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import {
    hostsProblem,
    nameProblem,
    parseHostsInput,
    valueProblem,
} from "@services/runtime/model/secrets";
import {
    useCreateRuntimeEnvironment,
    useRuntimeSettings,
} from "@services/runtime/queries";
import {
    useCreateRuntimeSecret,
    useRuntimeSecrets,
} from "@services/runtime/secrets";
import {
    ArrowLeftIcon,
    ArrowRightIcon,
    CheckIcon,
    CircleHelpIcon,
    CopyIcon,
    ExternalLinkIcon,
    GlobeIcon,
    KeyRoundIcon,
    PlayIcon,
    PlusIcon,
    SparklesIcon,
    TerminalIcon,
    Trash2Icon,
} from "lucide-react";

type ConnectedRepo = { repositoryId: string; repositoryName?: string };

type SelectedRepo = {
    repositoryId: string;
    repositoryName: string;
    alias: string;
    pairBranches: boolean;
};

type SetupMode = "choose" | "dashboard";
type WizardStep = 1 | 2 | 3;

type PlainEnvVar = { name: string; value: string };
type VarType = "plain" | "secret";

const appendPlainEnvVars = (yaml: string, vars: readonly PlainEnvVar[]): string => {
    if (vars.length === 0) return yaml;
    const lines = vars.map((v) => `  ${v.name}: ${JSON.stringify(v.value)}`);
    const trimmed = yaml.trimEnd();
    if (/^env:\s*$/m.test(trimmed)) {
        return trimmed.replace(/^env:\s*$/m, `env:\n${lines.join("\n")}`) + "\n";
    }
    return `${trimmed}\nenv:\n${lines.join("\n")}\n`;
};

const RECIPE_DOCS_URL = "https://docs.kodus.io/how_to_use/en/runtime/recipes";

const EXAMPLE_RECIPE = `version: 1
services:
  compose:
    files: [compose.yaml]
    public: app
  expose:
    - { service: app, port: 3000, kind: http }`;

const AGENT_PROMPT = `Set up a Kodus Runtime environment for this repository (and any sibling repositories it boots with) using the Kodus CLI:

1. Inspect how the app builds, starts locally, and exposes its health check (compose files, Dockerfile, start commands, ports, and required env vars).
2. Authenticate with \`kodus auth login\` if needed.
3. Validate the recipe YAML and submit it directly to Kodus (do not commit a .kodus/workspace.yaml file to git).
4. Run a simulation against a recent pull request to confirm the environment boots cleanly.`;

const CopyableCommand = ({
    step,
    label,
    command,
}: {
    step: number;
    label: string;
    command: string;
}) => {
    const [copied, setCopied] = useState(false);

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(command);
            setCopied(true);
            setTimeout(() => setCopied(false), 1800);
        } catch {
            toast({
                variant: "danger",
                title: "Couldn't copy to clipboard",
            });
        }
    };

    return (
        <div className="flex flex-col gap-1.5">
            <span className="text-text-secondary text-xs">
                {step}. {label}
            </span>
            <div className="border-card-lv3/60 bg-background/70 flex items-center justify-between gap-2 rounded-lg border px-3 py-2">
                <code className="text-text-primary overflow-x-auto font-mono text-xs whitespace-nowrap">
                    {command}
                </code>
                <button
                    type="button"
                    onClick={copy}
                    aria-label={`Copy ${label}`}
                    className="text-text-tertiary hover:text-text-primary shrink-0 rounded p-1 transition-colors">
                    {copied ? (
                        <CheckIcon className="text-success size-3.5" />
                    ) : (
                        <CopyIcon className="size-3.5" />
                    )}
                </button>
            </div>
        </div>
    );
};

const StepMarker = ({
    step,
    current,
    done,
    icon,
}: {
    step: WizardStep;
    current: WizardStep;
    done: boolean;
    icon: React.ReactNode;
}) => {
    const active = step === current;
    return (
        <div
            className={`flex size-8 shrink-0 items-center justify-center rounded-lg border transition-colors ${
                done
                    ? "border-primary-light/60 bg-primary-light text-primary-dark"
                    : active
                      ? "border-primary-light/60 bg-primary-light/15 text-primary-light"
                      : "border-card-lv3/70 bg-card-lv2 text-text-tertiary"
            }`}>
            {done ? <CheckIcon className="size-4" /> : icon}
        </div>
    );
};

export const NewEnvironmentPage = () => {
    const router = useRouter();
    const settings = useRuntimeSettings();
    const canManageSecrets = usePermission(
        Action.Manage,
        ResourceType.RuntimeEnvironment,
    );
    const secrets = useRuntimeSecrets(canManageSecrets);
    const createSecret = useCreateRuntimeSecret();
    const createEnv = useCreateRuntimeEnvironment();

    const [mode, setMode] = useState<SetupMode>("choose");
    const [copiedPrompt, setCopiedPrompt] = useState(false);

    // Wizard state
    const [step, setStep] = useState<WizardStep>(1);
    const [name, setName] = useState("");
    const [nameTouched, setNameTouched] = useState(false);
    const [selected, setSelected] = useState<SelectedRepo[]>([]);
    const [pickerKey, setPickerKey] = useState(0);
    const [recipeContent, setRecipeContent] = useState("");

    // Step 2 inline variable composer (plain env vars + encrypted secrets)
    const [plainVars, setPlainVars] = useState<PlainEnvVar[]>([]);
    const [showVarForm, setShowVarForm] = useState(false);
    const [varType, setVarType] = useState<VarType>("plain");
    const [varName, setVarName] = useState("");
    const [varValue, setVarValue] = useState("");
    const [secretHosts, setSecretHosts] = useState("");

    // Step 3 outbound hosts
    const [extraHosts, setExtraHosts] = useState<string[]>([]);
    const [hostInput, setHostInput] = useState("");
    const [submitting, setSubmitting] = useState(false);

    const repositories: ConnectedRepo[] = settings.data?.repositories ?? [];
    const available = repositories
        .filter((r) => !selected.some((s) => s.repositoryId === r.repositoryId))
        .sort((a, b) =>
            (a.repositoryName ?? a.repositoryId).localeCompare(
                b.repositoryName ?? b.repositoryId,
            ),
        );

    const addRepo = (repositoryId: string) => {
        const repo = repositories.find((r) => r.repositoryId === repositoryId);
        if (!repo) return;
        const repoName = repo.repositoryName ?? repo.repositoryId;
        const baseAlias = defaultRepositoryAlias(repoName);
        let alias = baseAlias;
        let suffix = 2;
        while (selected.some((s) => s.alias === alias)) {
            alias = `${baseAlias}-${suffix++}`;
        }
        setSelected((prev) => [
            ...prev,
            {
                repositoryId: repo.repositoryId,
                repositoryName: repoName,
                alias,
                pairBranches: false,
            },
        ]);
        setPickerKey((k) => k + 1);
        if (!nameTouched && !name.trim()) {
            setName(shortRepositoryName(repoName) ?? repoName);
        }
    };

    const updateRepo = (
        repositoryId: string,
        patch: Partial<Pick<SelectedRepo, "alias" | "pairBranches">>,
    ) => {
        setSelected((prev) =>
            prev.map((r) =>
                r.repositoryId === repositoryId ? { ...r, ...patch } : r,
            ),
        );
    };

    const removeRepo = (repositoryId: string) => {
        setSelected((prev) =>
            prev.filter((r) => r.repositoryId !== repositoryId),
        );
    };

    const step1Valid =
        name.trim().length > 0 &&
        selected.length > 0 &&
        recipeContent.trim().length > 0;

    const copyAgentPrompt = async () => {
        try {
            await navigator.clipboard.writeText(AGENT_PROMPT);
            setCopiedPrompt(true);
            toast({
                variant: "success",
                title: "Agent prompt copied",
                description:
                    "Paste it into Claude Code, Cursor, or Codex in your repository.",
            });
            setTimeout(() => setCopiedPrompt(false), 2000);
        } catch {
            toast({
                variant: "danger",
                title: "Couldn't copy the prompt",
            });
        }
    };

    const parsedSecretHosts = parseHostsInput(secretHosts);
    const varNameErr = varName ? nameProblem(varName) : undefined;
    const varValErr = varValue ? valueProblem(varValue) : undefined;
    const secretHostsErr =
        varType === "secret" && secretHosts
            ? hostsProblem(parsedSecretHosts)
            : undefined;
    const canSaveVar =
        varName.trim().length > 0 &&
        varValue.length > 0 &&
        !varNameErr &&
        !varValErr &&
        (varType === "plain" ||
            (parsedSecretHosts.length > 0 &&
                !secretHostsErr &&
                canManageSecrets &&
                !createSecret.isPending));

    const saveVariable = () => {
        if (!canSaveVar) return;
        const cleanName = varName.trim();
        if (varType === "plain") {
            setPlainVars((prev) => [
                ...prev.filter((v) => v.name !== cleanName),
                { name: cleanName, value: varValue },
            ]);
            setVarName("");
            setVarValue("");
            setShowVarForm(false);
            return;
        }
        createSecret.mutate(
            {
                name: cleanName,
                value: varValue,
                hosts: parsedSecretHosts,
            },
            {
                onSuccess: () => {
                    toast({
                        variant: "success",
                        title: `Saved secret ${cleanName}`,
                    });
                    setVarName("");
                    setVarValue("");
                    setSecretHosts("");
                    setShowVarForm(false);
                },
                onError: (error) =>
                    toast({
                        variant: "danger",
                        title: "Couldn't save secret",
                        description: runtimeErrorMessage(error, {
                            fallback: "Try again in a moment.",
                        }),
                    }),
            },
        );
    };

    const addExtraHost = () => {
        const cleaned = hostInput
            .trim()
            .toLowerCase()
            .replace(/^https?:\/\//, "")
            .replace(/\/.*$/, "");
        if (!cleaned || extraHosts.includes(cleaned)) {
            setHostInput("");
            return;
        }
        setExtraHosts((prev) => [...prev, cleaned]);
        setHostInput("");
    };

    const submitEnvironment = async () => {
        if (!step1Valid || submitting || createEnv.isPending) return;
        setSubmitting(true);
        try {
            const finalRecipe = appendPlainEnvVars(recipeContent, plainVars);
            const created = await createEnv.mutateAsync({
                name: name.trim(),
                repositories: selected.map((r) => ({
                    repositoryId: r.repositoryId,
                    alias: r.alias.trim(),
                    pairBranches: r.pairBranches,
                })),
                recipe: { content: finalRecipe },
            });

            if (created?.environmentId && extraHosts.length > 0) {
                await Promise.allSettled(
                    extraHosts.map((host) =>
                        approveEgressHost({
                            environmentId: created.environmentId,
                            host,
                            mode: "inspected",
                            source: "settings",
                        }),
                    ),
                );
            }

            toast({
                variant: "success",
                title: `Created ${name.trim()}`,
                description: "Kody is building the environment now.",
            });
            if (created?.environmentId) {
                router.push(environmentHref(created.environmentId));
            } else {
                router.push("/runtime/environments");
            }
        } catch {
            // Error is shown inline via createEnv.error
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <Page.Root>
            <Page.Header sticky>
                <div className="flex flex-col gap-2">
                    {mode === "choose" ? (
                        <NextLink
                            href="/runtime/environments"
                            className="text-text-tertiary hover:text-text-primary flex w-fit items-center gap-1 text-xs transition-colors">
                            <ArrowLeftIcon className="size-3" aria-hidden />
                            Back to environments
                        </NextLink>
                    ) : (
                        <button
                            type="button"
                            onClick={() => setMode("choose")}
                            className="text-text-tertiary hover:text-text-primary flex w-fit items-center gap-1 text-xs transition-colors">
                            <ArrowLeftIcon className="size-3" aria-hidden />
                            Back to setup options
                        </button>
                    )}
                    <Heading variant="h1">
                        {mode === "choose"
                            ? "New environment"
                            : "Configure environment"}
                    </Heading>
                    <p className="text-text-secondary text-sm">
                        {mode === "choose"
                            ? "Choose how you want to set up this environment. Everything is stored in Kodus — no files committed to your repo."
                            : "Define the repositories, recipe YAML, secrets, and outbound access for this environment."}
                    </p>
                </div>
            </Page.Header>

            <Page.Content>
                {mode === "choose" ? (
                    <div className="grid w-full gap-5 md:grid-cols-2">
                        {/* Path 1: With your agent or CLI */}
                        <div className="border-card-lv3/60 bg-card-lv1 flex flex-col justify-between gap-6 rounded-xl border p-6">
                            <div className="flex flex-col gap-5">
                                <div className="flex flex-col gap-1.5">
                                    <h2 className="text-text-primary text-base font-semibold">
                                        With your agent or CLI
                                    </h2>
                                    <p className="text-text-secondary text-sm leading-relaxed">
                                        Let Claude Code, Cursor, or Codex
                                        inspect your repo and configure it via
                                        Kodus CLI — or run the commands yourself
                                        in the terminal.
                                    </p>
                                </div>

                                <Button
                                    type="button"
                                    size="md"
                                    variant="primary"
                                    leftIcon={
                                        copiedPrompt ? (
                                            <CheckIcon />
                                        ) : (
                                            <SparklesIcon />
                                        )
                                    }
                                    onClick={copyAgentPrompt}>
                                    {copiedPrompt
                                        ? "Agent prompt copied"
                                        : "Copy prompt for your agent"}
                                </Button>

                                <div className="border-card-lv3/50 flex flex-col gap-3 border-t pt-4">
                                    <span className="text-text-tertiary text-xs font-medium">
                                        Or run in your terminal
                                    </span>
                                    <CopyableCommand
                                        step={1}
                                        label="Install the CLI"
                                        command="npm i -g @kodus/cli"
                                    />
                                    <CopyableCommand
                                        step={2}
                                        label="Authenticate and push recipe"
                                        command="kodus auth login && kodus env init"
                                    />
                                    <CopyableCommand
                                        step={3}
                                        label="Simulate on a pull request"
                                        command="kodus env simulate <PR number>"
                                    />
                                </div>
                            </div>

                            <NextLink
                                href="/settings/team"
                                className="text-text-tertiary hover:text-text-primary text-xs underline-offset-2 hover:underline">
                                Need a team key? Manage keys in Team settings
                            </NextLink>
                        </div>

                        {/* Path 2: On the dashboard */}
                        <div className="border-card-lv3/60 bg-card-lv1 flex flex-col justify-between gap-6 rounded-xl border p-6">
                            <div className="flex flex-col gap-5">
                                <div className="flex flex-col gap-1.5">
                                    <h2 className="text-text-primary text-base font-semibold">
                                        On the dashboard
                                    </h2>
                                    <p className="text-text-secondary text-sm leading-relaxed">
                                        Configure everything right here in your
                                        browser — works for single or multi-repo
                                        stacks, with nothing to install.
                                    </p>
                                </div>

                                <ol className="text-text-secondary flex flex-col gap-3 text-sm">
                                    <li className="flex items-center gap-2.5">
                                        <TerminalIcon className="text-text-tertiary size-4 shrink-0" />
                                        1. Name, repositories &amp; recipe YAML
                                    </li>
                                    <li className="flex items-center gap-2.5">
                                        <KeyRoundIcon className="text-text-tertiary size-4 shrink-0" />
                                        2. Environment variables &amp; secrets
                                        (optional)
                                    </li>
                                    <li className="flex items-center gap-2.5">
                                        <GlobeIcon className="text-text-tertiary size-4 shrink-0" />
                                        3. Outbound network access (optional)
                                    </li>
                                </ol>
                            </div>

                            <Button
                                type="button"
                                size="md"
                                variant="secondary"
                                rightIcon={<ArrowRightIcon />}
                                onClick={() => setMode("dashboard")}>
                                Continue
                            </Button>
                        </div>
                    </div>
                ) : (
                    <div className="border-card-lv3/60 bg-card-lv1 flex w-full flex-col rounded-xl border p-6">
                        {/* Step 1: Name, repositories & recipe */}
                        <div className="flex gap-4">
                            <div className="flex flex-col items-center">
                                <StepMarker
                                    step={1}
                                    current={step}
                                    done={step > 1 && step1Valid}
                                    icon={<TerminalIcon className="size-4" />}
                                />
                                <div className="bg-card-lv3/60 my-2 w-px flex-1" />
                            </div>
                            <div className="flex min-w-0 flex-1 flex-col gap-4 pb-6">
                                <button
                                    type="button"
                                    onClick={() => setStep(1)}
                                    className="flex items-center justify-between text-left">
                                    <span className="text-text-primary text-sm font-semibold">
                                        1. Repositories &amp; recipe
                                    </span>
                                    {step !== 1 && step1Valid && (
                                        <span className="text-text-tertiary text-xs">
                                            {name.trim()} · {selected.length}{" "}
                                            {selected.length === 1
                                                ? "repo"
                                                : "repos"}
                                        </span>
                                    )}
                                </button>

                                {step === 1 && (
                                    <div className="flex flex-col gap-5">
                                        <div className="grid gap-4 sm:grid-cols-2">
                                            <div className="flex flex-col gap-1.5">
                                                <Label htmlFor="env-wizard-name">
                                                    Environment name
                                                </Label>
                                                <Input
                                                    id="env-wizard-name"
                                                    value={name}
                                                    onChange={(e) => {
                                                        setName(e.target.value);
                                                        setNameTouched(true);
                                                    }}
                                                    placeholder="e.g. checkout-stack"
                                                    maxLength={128}
                                                />
                                            </div>
                                            <div className="flex flex-col gap-1.5">
                                                <Label htmlFor="env-wizard-repo-picker">
                                                    Repositories
                                                </Label>
                                                <Select
                                                    key={pickerKey}
                                                    value=""
                                                    onValueChange={addRepo}
                                                    disabled={
                                                        available.length === 0
                                                    }>
                                                    <SelectTrigger id="env-wizard-repo-picker">
                                                        <SelectValue
                                                            placeholder={
                                                                available.length ===
                                                                0
                                                                    ? "All connected repositories added"
                                                                    : "Add a connected repository"
                                                            }
                                                        />
                                                    </SelectTrigger>
                                                    <SelectContent>
                                                        {available.map(
                                                            (repo) => (
                                                                <SelectItem
                                                                    key={
                                                                        repo.repositoryId
                                                                    }
                                                                    value={
                                                                        repo.repositoryId
                                                                    }>
                                                                    {repo.repositoryName ??
                                                                        repo.repositoryId}
                                                                </SelectItem>
                                                            ),
                                                        )}
                                                    </SelectContent>
                                                </Select>
                                            </div>
                                        </div>

                                        {selected.length > 0 && (
                                            <div className="border-card-lv3/60 bg-background/40 flex flex-col divide-y divide-white/5 rounded-lg border">
                                                {selected.map((repo) => (
                                                    <div
                                                        key={repo.repositoryId}
                                                        className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5">
                                                        <span className="text-text-primary min-w-0 flex-1 truncate text-sm font-medium">
                                                            {
                                                                repo.repositoryName
                                                            }
                                                        </span>
                                                        <div className="flex flex-wrap items-center gap-3">
                                                            {selected.length >
                                                                1 && (
                                                                <div className="flex items-center gap-1.5">
                                                                    <label className="text-text-secondary flex cursor-pointer items-center gap-2 text-xs">
                                                                        <Switch
                                                                            size="sm"
                                                                            checked={
                                                                                repo.pairBranches
                                                                            }
                                                                            onCheckedChange={(
                                                                                pairBranches,
                                                                            ) =>
                                                                                updateRepo(
                                                                                    repo.repositoryId,
                                                                                    {
                                                                                        pairBranches,
                                                                                    },
                                                                                )
                                                                            }
                                                                        />
                                                                        Match PR
                                                                        branch
                                                                    </label>
                                                                    <Tooltip>
                                                                        <TooltipTrigger
                                                                            asChild>
                                                                            <button
                                                                                type="button"
                                                                                aria-label="What Match PR branch means"
                                                                                className="text-text-tertiary hover:text-text-primary inline-flex items-center rounded-full p-0.5 transition-colors">
                                                                                <CircleHelpIcon className="size-3.5" />
                                                                            </button>
                                                                        </TooltipTrigger>
                                                                        <TooltipContent className="max-w-xs text-xs leading-relaxed">
                                                                            When
                                                                            a PR
                                                                            opens
                                                                            in
                                                                            another
                                                                            repo
                                                                            and
                                                                            this
                                                                            repo
                                                                            has
                                                                            an
                                                                            open
                                                                            PR
                                                                            with
                                                                            the
                                                                            same
                                                                            branch
                                                                            name,
                                                                            Kody
                                                                            boots
                                                                            both
                                                                            PR
                                                                            branches
                                                                            together
                                                                            instead
                                                                            of
                                                                            main.
                                                                        </TooltipContent>
                                                                    </Tooltip>
                                                                </div>
                                                            )}
                                                            <Button
                                                                type="button"
                                                                size="xs"
                                                                variant="tertiary"
                                                                aria-label={`Remove ${repo.repositoryName}`}
                                                                onClick={() =>
                                                                    removeRepo(
                                                                        repo.repositoryId,
                                                                    )
                                                                }>
                                                                <Trash2Icon className="size-3.5" />
                                                            </Button>
                                                        </div>
                                                    </div>
                                                ))}
                                            </div>
                                        )}

                                        <div className="flex flex-col gap-1.5">
                                            <div className="flex flex-wrap items-center justify-between gap-2">
                                                <div className="flex items-center gap-3">
                                                    <Label htmlFor="env-wizard-recipe">
                                                        Recipe YAML
                                                    </Label>
                                                    <a
                                                        href={RECIPE_DOCS_URL}
                                                        target="_blank"
                                                        rel="noopener noreferrer"
                                                        className="text-primary-light inline-flex items-center gap-1 text-xs font-medium underline-offset-2 hover:underline">
                                                        How recipes work
                                                        <ExternalLinkIcon
                                                            className="size-3"
                                                            aria-hidden
                                                        />
                                                    </a>
                                                </div>
                                                {!recipeContent.trim() && (
                                                    <button
                                                        type="button"
                                                        onClick={() =>
                                                            setRecipeContent(
                                                                EXAMPLE_RECIPE,
                                                            )
                                                        }
                                                        className="text-primary-light text-xs hover:underline">
                                                        Insert example
                                                    </button>
                                                )}
                                            </div>
                                            <p className="text-text-tertiary text-xs">
                                                Defines how this environment
                                                builds, boots services, and
                                                checks health. Stored in Kodus
                                                DB.
                                            </p>
                                            <textarea
                                                id="env-wizard-recipe"
                                                value={recipeContent}
                                                onChange={(e) =>
                                                    setRecipeContent(
                                                        e.target.value,
                                                    )
                                                }
                                                placeholder={EXAMPLE_RECIPE}
                                                rows={10}
                                                spellCheck={false}
                                                className="border-card-lv3 bg-background/70 text-text-primary placeholder:text-text-placeholder focus:ring-ring w-full rounded-lg border p-3.5 font-mono text-xs leading-relaxed focus:ring-2 focus:outline-none"
                                            />
                                        </div>

                                        <div className="flex justify-end">
                                            <Button
                                                type="button"
                                                size="md"
                                                variant="secondary"
                                                disabled={!step1Valid}
                                                onClick={() => setStep(2)}>
                                                Next
                                            </Button>
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>

                        {/* Step 2: Environment variables (optional) */}
                        <div className="flex gap-4">
                            <div className="flex flex-col items-center">
                                <StepMarker
                                    step={2}
                                    current={step}
                                    done={step > 2}
                                    icon={<KeyRoundIcon className="size-4" />}
                                />
                                <div className="bg-card-lv3/60 my-2 w-px flex-1" />
                            </div>
                            <div className="flex min-w-0 flex-1 flex-col gap-4 pb-6">
                                <button
                                    type="button"
                                    disabled={!step1Valid}
                                    onClick={() => step1Valid && setStep(2)}
                                    className="flex items-center justify-between text-left disabled:opacity-50">
                                    <span className="text-text-primary text-sm font-semibold">
                                        2. Environment variables (optional)
                                    </span>
                                    {step !== 2 && (
                                        <span className="text-text-tertiary text-xs">
                                            {plainVars.length +
                                                (secrets.data?.secrets
                                                    ?.length ?? 0)}{" "}
                                            configured
                                        </span>
                                    )}
                                </button>

                                {step === 2 && (
                                    <div className="flex flex-col gap-4">
                                        <p className="text-text-secondary text-xs">
                                            Add plain environment variables
                                            (saved with your recipe) or
                                            encrypted secrets (injected only on
                                            outbound requests to allowed hosts).
                                        </p>

                                        {plainVars.length > 0 ||
                                        (secrets.data?.secrets &&
                                            secrets.data.secrets.length > 0) ? (
                                            <div className="border-card-lv3/60 bg-background/40 flex flex-col divide-y divide-white/5 rounded-lg border">
                                                {plainVars.map((v) => (
                                                    <div
                                                        key={`plain:${v.name}`}
                                                        className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
                                                        <div className="flex min-w-0 items-center gap-2">
                                                            <code className="text-text-primary font-mono font-medium">
                                                                {v.name}
                                                            </code>
                                                            <span className="border-card-lv3/60 bg-card-lv2 text-text-tertiary rounded px-1.5 py-0.5 text-[10px]">
                                                                Non-secret
                                                            </span>
                                                        </div>
                                                        <div className="flex items-center gap-2">
                                                            <code className="text-text-secondary max-w-xs truncate font-mono">
                                                                {v.value}
                                                            </code>
                                                            <button
                                                                type="button"
                                                                aria-label={`Remove ${v.name}`}
                                                                onClick={() =>
                                                                    setPlainVars(
                                                                        (
                                                                            prev,
                                                                        ) =>
                                                                            prev.filter(
                                                                                (
                                                                                    item,
                                                                                ) =>
                                                                                    item.name !==
                                                                                    v.name,
                                                                            ),
                                                                    )
                                                                }
                                                                className="text-text-tertiary hover:text-text-primary">
                                                                <Trash2Icon className="size-3.5" />
                                                            </button>
                                                        </div>
                                                    </div>
                                                ))}
                                                {(
                                                    secrets.data?.secrets ?? []
                                                ).map((s) => (
                                                    <div
                                                        key={`secret:${s.name}`}
                                                        className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
                                                        <div className="flex min-w-0 items-center gap-2">
                                                            <code className="text-text-primary font-mono font-medium">
                                                                {s.name}
                                                            </code>
                                                            <span className="border-primary-light/30 bg-primary-light/10 text-primary-light rounded border px-1.5 py-0.5 text-[10px]">
                                                                Secret
                                                            </span>
                                                        </div>
                                                        <span className="text-text-tertiary truncate">
                                                            {s.hosts.join(", ")}
                                                        </span>
                                                    </div>
                                                ))}
                                            </div>
                                        ) : (
                                            <div className="border-card-lv3/60 bg-background/40 flex flex-col items-center gap-2 rounded-lg border border-dashed py-6 text-center">
                                                <p className="text-text-primary text-sm font-medium">
                                                    No environment variables
                                                    configured
                                                </p>
                                                <p className="text-text-tertiary text-xs">
                                                    Add plain variables or
                                                    encrypted secrets your app
                                                    needs during Runs.
                                                </p>
                                            </div>
                                        )}

                                        <div>
                                            <Button
                                                type="button"
                                                size="sm"
                                                variant="secondary"
                                                leftIcon={<PlusIcon />}
                                                onClick={() =>
                                                    setShowVarForm(true)
                                                }>
                                                Add variable
                                            </Button>
                                        </div>

                                        <Dialog
                                            open={showVarForm}
                                            onOpenChange={(open) => {
                                                setShowVarForm(open);
                                                if (!open) {
                                                    setVarName("");
                                                    setVarValue("");
                                                    setSecretHosts("");
                                                }
                                            }}>
                                            <DialogContent className="max-w-md">
                                                <DialogHeader>
                                                    <DialogTitle>
                                                        Add environment variable
                                                    </DialogTitle>
                                                </DialogHeader>
                                                <div className="flex flex-col gap-4">
                                                    <div className="flex flex-col gap-1.5">
                                                        <Label htmlFor="wizard-var-name">
                                                            Name
                                                        </Label>
                                                        <Input
                                                            id="wizard-var-name"
                                                            placeholder="VARIABLE_NAME"
                                                            value={varName}
                                                            onChange={(e) =>
                                                                setVarName(
                                                                    e.target
                                                                        .value,
                                                                )
                                                            }
                                                        />
                                                        {varNameErr && (
                                                            <span className="text-danger text-xs">
                                                                {varNameErr}
                                                            </span>
                                                        )}
                                                    </div>

                                                    <div className="flex flex-col gap-1.5">
                                                        <Label htmlFor="wizard-var-value">
                                                            Value
                                                        </Label>
                                                        <Input
                                                            id="wizard-var-value"
                                                            type={
                                                                varType ===
                                                                "secret"
                                                                    ? "password"
                                                                    : "text"
                                                            }
                                                            placeholder={
                                                                varType ===
                                                                "secret"
                                                                    ? "Secret value"
                                                                    : "Value"
                                                            }
                                                            value={varValue}
                                                            onChange={(e) =>
                                                                setVarValue(
                                                                    e.target
                                                                        .value,
                                                                )
                                                            }
                                                        />
                                                        {varValErr && (
                                                            <span className="text-danger text-xs">
                                                                {varValErr}
                                                            </span>
                                                        )}
                                                    </div>

                                                    <div className="flex flex-col gap-1.5">
                                                        <Label htmlFor="wizard-var-type">
                                                            Type
                                                        </Label>
                                                        <Select
                                                            value={varType}
                                                            onValueChange={(
                                                                v,
                                                            ) =>
                                                                setVarType(
                                                                    v ===
                                                                        "secret"
                                                                        ? "secret"
                                                                        : "plain",
                                                                )
                                                            }>
                                                            <SelectTrigger id="wizard-var-type">
                                                                <SelectValue />
                                                            </SelectTrigger>
                                                            <SelectContent>
                                                                <SelectItem value="plain">
                                                                    Non-secret —
                                                                    always
                                                                    visible
                                                                </SelectItem>
                                                                {canManageSecrets && (
                                                                    <SelectItem value="secret">
                                                                        Secret —
                                                                        encrypted
                                                                        in Kodus
                                                                    </SelectItem>
                                                                )}
                                                            </SelectContent>
                                                        </Select>
                                                    </div>

                                                    {varType === "secret" && (
                                                        <div className="flex flex-col gap-1.5">
                                                            <Label htmlFor="wizard-secret-hosts">
                                                                Allowed hosts
                                                            </Label>
                                                            <Input
                                                                id="wizard-secret-hosts"
                                                                placeholder="api.stripe.com"
                                                                value={
                                                                    secretHosts
                                                                }
                                                                onChange={(e) =>
                                                                    setSecretHosts(
                                                                        e.target
                                                                            .value,
                                                                    )
                                                                }
                                                            />
                                                            <span className="text-text-tertiary text-xs">
                                                                The secret is
                                                                injected only on
                                                                outbound
                                                                requests to
                                                                these hosts.
                                                            </span>
                                                            {secretHostsErr && (
                                                                <span className="text-danger text-xs">
                                                                    {
                                                                        secretHostsErr
                                                                    }
                                                                </span>
                                                            )}
                                                        </div>
                                                    )}
                                                </div>
                                                <DialogFooter>
                                                    <Button
                                                        type="button"
                                                        size="md"
                                                        variant="cancel"
                                                        onClick={() =>
                                                            setShowVarForm(
                                                                false,
                                                            )
                                                        }>
                                                        Cancel
                                                    </Button>
                                                    <Button
                                                        type="button"
                                                        size="md"
                                                        variant="primary"
                                                        disabled={!canSaveVar}
                                                        loading={
                                                            createSecret.isPending
                                                        }
                                                        onClick={saveVariable}>
                                                        Add variable
                                                    </Button>
                                                </DialogFooter>
                                            </DialogContent>
                                        </Dialog>

                                        <div className="flex justify-end gap-2">
                                            <Button
                                                type="button"
                                                size="md"
                                                variant="cancel"
                                                onClick={() => setStep(1)}>
                                                Back
                                            </Button>
                                            <Button
                                                type="button"
                                                size="md"
                                                variant="secondary"
                                                onClick={() => setStep(3)}>
                                                Next
                                            </Button>
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>

                        {/* Step 3: Outbound network access (optional) */}
                        <div className="flex gap-4">
                            <div className="flex flex-col items-center">
                                <StepMarker
                                    step={3}
                                    current={step}
                                    done={false}
                                    icon={<GlobeIcon className="size-4" />}
                                />
                            </div>
                            <div className="flex min-w-0 flex-1 flex-col gap-4">
                                <button
                                    type="button"
                                    disabled={!step1Valid}
                                    onClick={() => step1Valid && setStep(3)}
                                    className="flex items-center justify-between text-left disabled:opacity-50">
                                    <span className="text-text-primary text-sm font-semibold">
                                        3. Outbound network access (optional)
                                    </span>
                                    {step !== 3 && extraHosts.length > 0 && (
                                        <span className="text-text-tertiary text-xs">
                                            {extraHosts.length} extra{" "}
                                            {extraHosts.length === 1
                                                ? "host"
                                                : "hosts"}
                                        </span>
                                    )}
                                </button>

                                {step === 3 && (
                                    <div className="flex flex-col gap-4">
                                        <p className="text-text-secondary text-xs">
                                            Environments stay isolated from the
                                            internet by default, with common
                                            package registries allowed. Add any
                                            extra hostnames this environment
                                            needs during build or boot.
                                        </p>

                                        <div className="flex gap-2">
                                            <div className="flex-1">
                                                <Input
                                                    aria-label="Allowed host"
                                                    placeholder="e.g. api.example.com"
                                                    value={hostInput}
                                                    onChange={(e) =>
                                                        setHostInput(
                                                            e.target.value,
                                                        )
                                                    }
                                                    onKeyDown={(e) => {
                                                        if (e.key === "Enter") {
                                                            e.preventDefault();
                                                            addExtraHost();
                                                        }
                                                    }}
                                                />
                                            </div>
                                            <Button
                                                type="button"
                                                size="md"
                                                variant="secondary"
                                                disabled={!hostInput.trim()}
                                                onClick={addExtraHost}>
                                                Add host
                                            </Button>
                                        </div>

                                        {extraHosts.length > 0 && (
                                            <div className="flex flex-wrap gap-2">
                                                {extraHosts.map((host) => (
                                                    <span
                                                        key={host}
                                                        className="border-card-lv3/60 bg-card-lv2 text-text-primary inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 font-mono text-xs">
                                                        {host}
                                                        <button
                                                            type="button"
                                                            aria-label={`Remove ${host}`}
                                                            onClick={() =>
                                                                setExtraHosts(
                                                                    (prev) =>
                                                                        prev.filter(
                                                                            (
                                                                                h,
                                                                            ) =>
                                                                                h !==
                                                                                host,
                                                                        ),
                                                                )
                                                            }
                                                            className="text-text-tertiary hover:text-text-primary">
                                                            ×
                                                        </button>
                                                    </span>
                                                ))}
                                            </div>
                                        )}

                                        {createEnv.isError && (
                                            <p
                                                role="alert"
                                                className="text-danger text-sm">
                                                {runtimeErrorMessage(
                                                    createEnv.error,
                                                    {
                                                        fallback:
                                                            "Couldn't create the environment. Check your recipe YAML and try again.",
                                                    },
                                                )}
                                            </p>
                                        )}

                                        <div className="flex items-center justify-end gap-2 pt-2">
                                            <Button
                                                type="button"
                                                size="md"
                                                variant="cancel"
                                                onClick={() => setStep(2)}>
                                                Back
                                            </Button>
                                            <Button
                                                type="button"
                                                size="md"
                                                variant="primary"
                                                leftIcon={<PlayIcon />}
                                                disabled={!step1Valid}
                                                loading={
                                                    submitting ||
                                                    createEnv.isPending
                                                }
                                                onClick={submitEnvironment}>
                                                Save &amp; build
                                            </Button>
                                        </div>
                                    </div>
                                )}
                            </div>
                        </div>
                    </div>
                )}
            </Page.Content>
        </Page.Root>
    );
};
