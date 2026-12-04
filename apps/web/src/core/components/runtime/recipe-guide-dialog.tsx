"use client";

import { useState } from "react";
import { Button } from "@components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@components/ui/dialog";
import { BookOpenIcon, CheckIcon, CopyIcon } from "lucide-react";

const SINGLE_REPO_EXAMPLE = `version: 1
services:
  compose:
    files: [compose.yaml]
    public: app
    health: /health
    env:
      NODE_ENV: test
  expose:
    - { service: app, port: 3000, kind: http }`;

const MULTI_REPO_EXAMPLE = `version: 1
services:
  compose:
    files: [ws/checkout-api/compose.yaml]
    public: web
    health: /health
  expose:
    - { service: web, port: 3000, kind: http }
    - { service: api, port: 4000, kind: http }`;

const ExampleBlock = ({
    title,
    yaml,
    onUse,
}: {
    title: string;
    yaml: string;
    onUse?: (yaml: string) => void;
}) => {
    const [copied, setCopied] = useState(false);

    const copy = async () => {
        try {
            await navigator.clipboard.writeText(yaml);
            setCopied(true);
            setTimeout(() => setCopied(false), 1600);
        } catch {
            // ignore clipboard failure
        }
    };

    return (
        <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
                <span className="text-text-primary text-xs font-medium">
                    {title}
                </span>
                <div className="flex items-center gap-2">
                    <button
                        type="button"
                        onClick={copy}
                        className="text-text-tertiary hover:text-text-primary inline-flex items-center gap-1 text-xs transition-colors">
                        {copied ? (
                            <CheckIcon className="text-success size-3" />
                        ) : (
                            <CopyIcon className="size-3" />
                        )}
                        {copied ? "Copied" : "Copy"}
                    </button>
                    {onUse && (
                        <button
                            type="button"
                            onClick={() => onUse(yaml)}
                            className="text-primary-light text-xs font-medium hover:underline">
                            Use in editor
                        </button>
                    )}
                </div>
            </div>
            <pre className="border-card-lv3/60 bg-background/70 text-text-primary overflow-x-auto rounded-lg border p-3 font-mono text-xs leading-relaxed">
                {yaml}
            </pre>
        </div>
    );
};

export const RecipeGuideDialog = ({
    onUseExample,
}: {
    onUseExample?: (yaml: string) => void;
}) => {
    const [open, setOpen] = useState(false);

    const handleUse = (yaml: string) => {
        onUseExample?.(yaml);
        setOpen(false);
    };

    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>
                <button
                    type="button"
                    className="text-primary-light inline-flex items-center gap-1 text-xs font-medium underline-offset-2 hover:underline">
                    <BookOpenIcon className="size-3.5" aria-hidden />
                    How recipes work
                </button>
            </DialogTrigger>
            <DialogContent className="max-w-2xl">
                <DialogHeader>
                    <DialogTitle>How recipes work</DialogTitle>
                    <p className="text-text-secondary text-sm">
                        A recipe is a YAML configuration stored in Kodus that
                        tells Kody how to build, start, and verify your
                        environment on every Run.
                    </p>
                </DialogHeader>

                <div className="flex max-h-[65vh] flex-col gap-5 overflow-y-auto pr-1">
                    <div className="grid gap-3 sm:grid-cols-2">
                        <div className="border-card-lv3/60 bg-card-lv1 flex flex-col gap-1 rounded-lg border p-3">
                            <code className="text-primary-light font-mono text-xs">
                                services.compose
                            </code>
                            <p className="text-text-secondary text-xs leading-relaxed">
                                Points to your Compose files, which service is{" "}
                                <code className="font-mono">public</code>, the{" "}
                                <code className="font-mono">health</code> path
                                Kody waits on, and non-secret{" "}
                                <code className="font-mono">env</code> vars.
                            </p>
                        </div>
                        <div className="border-card-lv3/60 bg-card-lv1 flex flex-col gap-1 rounded-lg border p-3">
                            <code className="text-primary-light font-mono text-xs">
                                services.expose
                            </code>
                            <p className="text-text-secondary text-xs leading-relaxed">
                                Lists the HTTP ports Kody probes during Runs and
                                opens for previews (e.g.{" "}
                                <code className="font-mono">port: 3000</code>).
                            </p>
                        </div>
                        <div className="border-card-lv3/60 bg-card-lv1 flex flex-col gap-1 rounded-lg border p-3">
                            <code className="text-primary-light font-mono text-xs">
                                ws/&lt;folder&gt;
                            </code>
                            <p className="text-text-secondary text-xs leading-relaxed">
                                In multi-repo environments, each repository is
                                cloned under{" "}
                                <code className="font-mono">ws/&lt;folder&gt;</code>{" "}
                                so compose files and build contexts can
                                reference sibling repos.
                            </p>
                        </div>
                        <div className="border-card-lv3/60 bg-card-lv1 flex flex-col gap-1 rounded-lg border p-3">
                            <code className="text-primary-light font-mono text-xs">
                                Secrets
                            </code>
                            <p className="text-text-secondary text-xs leading-relaxed">
                                Never put real API keys in the recipe YAML. Save
                                them in <strong>Secrets</strong> — Kodus injects
                                them only on outbound requests to allowed hosts.
                            </p>
                        </div>
                    </div>

                    <ExampleBlock
                        title="Single repository (Docker Compose)"
                        yaml={SINGLE_REPO_EXAMPLE}
                        onUse={onUseExample ? handleUse : undefined}
                    />
                    <ExampleBlock
                        title="Multi-repository stack"
                        yaml={MULTI_REPO_EXAMPLE}
                        onUse={onUseExample ? handleUse : undefined}
                    />
                </div>

                <div className="flex justify-end pt-2">
                    <Button
                        type="button"
                        size="md"
                        variant="secondary"
                        onClick={() => setOpen(false)}>
                        Got it
                    </Button>
                </div>
            </DialogContent>
        </Dialog>
    );
};
