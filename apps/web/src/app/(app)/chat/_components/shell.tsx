import { Card } from "@components/ui/card";
import { SvgKodus } from "@components/ui/icons/SvgKodus";
import { Page } from "@components/ui/page";
import { Spinner } from "@components/ui/spinner";
import { AlertTriangleIcon } from "lucide-react";

export function Shell({ children }: { children: React.ReactNode }) {
    return (
        <Page.Root className="flex h-full w-full flex-col items-center justify-center overflow-auto">
            <Card
                color="lv1"
                className="flex w-full max-w-md flex-col gap-6 p-8">
                <SvgKodus className="h-7 self-center" />
                {children}
            </Card>
        </Page.Root>
    );
}

export function Waiting({ children }: { children: React.ReactNode }) {
    return (
        <Shell>
            <div
                role="status"
                className="text-text-secondary flex flex-col items-center gap-4 text-sm">
                <Spinner className="size-7" />
                {children}
            </div>
        </Shell>
    );
}

export function Problem({ children }: { children: React.ReactNode }) {
    return (
        <div
            role="alert"
            className="bg-danger/10 text-danger flex items-start gap-2 rounded-lg p-3 text-sm">
            <AlertTriangleIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span className="text-pretty">{children}</span>
        </div>
    );
}
