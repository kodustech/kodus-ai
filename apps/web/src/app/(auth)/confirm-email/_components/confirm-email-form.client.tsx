"use client";

import { Suspense, useEffect, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Button } from "@components/ui/button";
import { FormControl } from "@components/ui/form-control";
import { Input } from "@components/ui/input";
import { toast } from "@components/ui/toaster/use-toast";
import { zodResolver } from "@hookform/resolvers/zod";
import {
    isAccountPassword,
    PASSWORD_NUMBER,
    PASSWORD_SYMBOL,
    PASSWORD_UPPERCASE,
} from "@libs/identity/domain/account-password";
import { isAxiosError } from "axios";
import { CheckIcon, Eye, EyeClosed } from "lucide-react";
import { signIn } from "next-auth/react";
import { Controller, useForm } from "react-hook-form";
import { cn } from "src/core/utils/components";
import { confirmEmail } from "src/lib/auth/fetchers";
import { z } from "zod";

// The link proves who reads the inbox, not who chose the account's password.
// So the person confirming sets the password here, and signs in with it.
const confirmEmailFormSchema = z
    .object({
        token: z
            .string({
                error: (issue) =>
                    issue.input === undefined ? "Token is required" : undefined,
            })
            .min(1, {
                error: "Token is required",
            }),
        password: z
            .string({
                error: (issue) =>
                    issue.input === undefined ? "Enter a password" : undefined,
            })
            .min(8, {
                error: "Invalid password",
            })
            .refine(isAccountPassword, {
                error: "Password must include at least 1 uppercase letter, 1 number, and 1 special character",
            }),
        confirmPassword: z.string({
            error: (issue) =>
                issue.input === undefined ? "Confirm your password" : undefined,
        }),
    })
    .superRefine(({ confirmPassword, password }, ctx) => {
        if (confirmPassword !== password) {
            ctx.addIssue({
                code: "custom",
                message: "Passwords must match",
                path: ["confirmPassword"],
            });
        }
    });

type ConfirmEmailFormSchema = z.infer<typeof confirmEmailFormSchema>;

type ConfirmEmailFormProps = {
    submitLabel?: string;
};

export const ConfirmEmailForm = ({
    submitLabel = "Confirm Email",
}: ConfirmEmailFormProps) => {
    const searchParams = useSearchParams();
    const router = useRouter();
    const form = useForm<ConfirmEmailFormSchema>({
        mode: "all",
        resolver: zodResolver(confirmEmailFormSchema),
        defaultValues: { token: "", password: "", confirmPassword: "" },
    });
    const { setValue } = form;
    const [typePassword, setTypePassword] = useState<"password" | "text">(
        "password",
    );

    useEffect(() => {
        const token = searchParams.get("token");
        if (token) {
            setValue("token", token, { shouldValidate: true });
        }
    }, [searchParams, setValue]);

    const onSubmit = form.handleSubmit(async ({ token, password }) => {
        let email: string | undefined;
        let alreadyConfirmed = false;
        try {
            ({ email, alreadyConfirmed } = await confirmEmail(token, password));
        } catch (error) {
            const status = isAxiosError(error)
                ? error.response?.status
                : undefined;
            toast({
                title: "Error",
                description:
                    status === 400
                        ? "This link is invalid or has expired. Request a new confirmation email."
                        : "We couldn't confirm your email. Please try again.",
                variant: "danger",
            });
            return;
        }

        // The password typed here was not saved: sign in with the current one.
        if (alreadyConfirmed) {
            toast({
                title: "Email already confirmed",
                description: "Sign in with your current password.",
                variant: "info",
            });
            router.push("/sign-in");
            return;
        }

        toast({
            title: "Email confirmed",
            description: "Your email was confirmed and your password set.",
            variant: "success",
        });

        if (!email) {
            router.push("/sign-in");
            return;
        }
        // Confirming ends every earlier session: sign in with the password
        // just set.
        await signIn("credentials", {
            email,
            password,
            redirect: true,
            redirectTo: "/setup",
        });
    });

    const {
        isLoading: formIsLoading,
        isValidating: formIsValidating,
        isValid: formIsValid,
        isSubmitting: formIsSubmitting,
    } = form.formState;

    const password = form.watch("password");
    const passwordRules = useMemo(
        () => [
            { text: "8 characters", valid: (password?.length ?? 0) >= 8 },
            {
                text: "1 uppercase letter",
                valid: PASSWORD_UPPERCASE.test(password ?? ""),
            },
            { text: "1 number", valid: PASSWORD_NUMBER.test(password ?? "") },
            {
                text: "1 symbol",
                valid: PASSWORD_SYMBOL.test(password ?? ""),
            },
        ],
        [password],
    );

    return (
        <Suspense>
            <form onSubmit={onSubmit} className="grid w-full gap-6">
                <Controller
                    name="token"
                    control={form.control}
                    render={({ field, fieldState, formState }) => (
                        <FormControl.Root>
                            <FormControl.Label htmlFor={field.name}>
                                Token
                            </FormControl.Label>

                            <FormControl.Input>
                                <Input
                                    {...field}
                                    id={field.name}
                                    placeholder="Paste your confirmation token"
                                    error={fieldState.error}
                                    autoCapitalize="none"
                                    autoCorrect="off"
                                    disabled={
                                        formState.isSubmitting ||
                                        formState.isLoading ||
                                        field.disabled
                                    }
                                />
                            </FormControl.Input>

                            <FormControl.Error>
                                {fieldState.error?.message}
                            </FormControl.Error>
                        </FormControl.Root>
                    )}
                />

                <Controller
                    name="password"
                    control={form.control}
                    render={({ field, fieldState, formState }) => (
                        <FormControl.Root>
                            <FormControl.Label htmlFor={field.name}>
                                Password
                            </FormControl.Label>

                            <FormControl.Input>
                                <Input
                                    {...field}
                                    id={field.name}
                                    type={typePassword}
                                    placeholder="Set your password"
                                    error={fieldState.error}
                                    autoCapitalize="none"
                                    autoCorrect="off"
                                    autoComplete="new-password"
                                    disabled={
                                        formState.isSubmitting ||
                                        formState.isLoading ||
                                        field.disabled
                                    }
                                    rightIcon={
                                        <Button
                                            size="icon-sm"
                                            variant="helper"
                                            type="button"
                                            className="-mr-2"
                                            onClick={() =>
                                                setTypePassword((current) =>
                                                    current === "password"
                                                        ? "text"
                                                        : "password",
                                                )
                                            }>
                                            {typePassword === "password" ? (
                                                <EyeClosed />
                                            ) : (
                                                <Eye />
                                            )}
                                        </Button>
                                    }
                                />
                            </FormControl.Input>

                            <FormControl.Error>
                                {fieldState.error?.message}
                            </FormControl.Error>

                            <FormControl.Helper className="mt-2 flex flex-col gap-1">
                                <span>
                                    This becomes the password you sign in with.
                                    It must have at least:
                                </span>
                                <div className="flex flex-row flex-wrap gap-1">
                                    {passwordRules.map((rule) => (
                                        <div
                                            key={rule.text}
                                            className={cn(
                                                "flex items-center gap-1 rounded-full px-2 py-1",
                                                "border border-[#6A57A433]",
                                                rule.valid &&
                                                    "border-success/20",
                                            )}>
                                            <div className="w-3 text-center">
                                                {rule.valid ? (
                                                    <CheckIcon className="text-success size-3" />
                                                ) : (
                                                    <span>•</span>
                                                )}
                                            </div>
                                            <span
                                                className={cn(
                                                    rule.valid &&
                                                        "text-success-foreground",
                                                )}>
                                                {rule.text}
                                            </span>
                                        </div>
                                    ))}
                                </div>
                            </FormControl.Helper>
                        </FormControl.Root>
                    )}
                />

                <Controller
                    name="confirmPassword"
                    control={form.control}
                    render={({ field, fieldState, formState }) => (
                        <FormControl.Root>
                            <FormControl.Label htmlFor={field.name}>
                                Confirm Password
                            </FormControl.Label>

                            <FormControl.Input>
                                <Input
                                    {...field}
                                    id={field.name}
                                    type="password"
                                    placeholder="Re-enter your password"
                                    error={fieldState.error}
                                    autoCapitalize="none"
                                    autoCorrect="off"
                                    autoComplete="new-password"
                                    disabled={
                                        formState.isSubmitting ||
                                        formState.isLoading ||
                                        field.disabled
                                    }
                                />
                            </FormControl.Input>

                            <FormControl.Error>
                                {fieldState.error?.message}
                            </FormControl.Error>
                        </FormControl.Root>
                    )}
                />

                <Button
                    size="lg"
                    type="submit"
                    variant="primary"
                    className="w-full"
                    disabled={!formIsValid}
                    rightIcon={<CheckIcon />}
                    loading={
                        formIsLoading || formIsSubmitting || formIsValidating
                    }>
                    {submitLabel}
                </Button>
            </form>
        </Suspense>
    );
};
