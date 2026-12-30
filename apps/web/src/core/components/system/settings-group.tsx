import type { ComponentPropsWithoutRef, ReactNode } from "react";
import { cn } from "src/core/utils/components";

/** A resting panel shared by settings pages, including read-only summaries. */
export const SettingsGroup = ({
    title,
    description,
    action,
    children,
    className,
    ...props
}: Omit<ComponentPropsWithoutRef<"section">, "title"> & {
    title?: ReactNode;
    description?: ReactNode;
    action?: ReactNode;
}) => (
    <section
        {...props}
        className={cn(
            "border-card-lv3/60 bg-card-lv1 divide-card-lv3/60 min-w-0 divide-y rounded-xl border",
            className,
        )}>
        {title && (
            <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 sm:px-6">
                <div className="flex min-w-0 flex-1 basis-52 flex-col gap-1">
                    <h2 className="text-text-primary text-base font-semibold">
                        {title}
                    </h2>
                    {description && (
                        <div className="text-text-secondary text-xs leading-5">
                            {description}
                        </div>
                    )}
                </div>
                {action}
            </div>
        )}
        {children}
    </section>
);
export const SettingsRow = ({
    title,
    description,
    control,
    action,
    inlineControl = false,
    htmlFor,
    children,
    className,
}: {
    title: ReactNode;
    description?: ReactNode;
    /** The switch, select or button on the right. */
    control?: ReactNode;
    /** Optional row action, below the setting on compact screens. */
    action?: ReactNode;
    /** Keep small controls such as switches beside their label. */
    inlineControl?: boolean;
    /** The control's id, so the title labels it. */
    htmlFor?: string;
    /** Shown under the row, full width: a field the setting opens up. */
    children?: ReactNode;
    className?: string;
}) => (
    <div
        className={cn(
            "@container/setting flex min-w-0 flex-col gap-4 px-5 py-4 sm:px-6",
            className,
        )}>
        <div
            className={
                action
                    ? "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-2 @min-[32rem]/setting:grid-cols-[minmax(0,1fr)_auto_auto]"
                    : inlineControl
                      ? "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-3"
                      : "flex flex-wrap items-center justify-between gap-x-8 gap-y-3"
            }>
            <div className="flex min-w-0 flex-1 basis-40 flex-col gap-1">
                {htmlFor ? (
                    <label
                        htmlFor={htmlFor}
                        className="text-text-primary text-sm font-medium">
                        {title}
                    </label>
                ) : (
                    <span className="text-text-primary text-sm font-medium">
                        {title}
                    </span>
                )}
                {description && (
                    <div className="text-text-secondary text-sm">
                        {description}
                    </div>
                )}
            </div>
            {action && (
                <div className="col-span-full row-start-2 @min-[32rem]/setting:col-auto @min-[32rem]/setting:row-auto">
                    {action}
                </div>
            )}
            {control && (
                <div className="flex max-w-full shrink-0 items-center">
                    {control}
                </div>
            )}
        </div>
        {children}
    </div>
);
