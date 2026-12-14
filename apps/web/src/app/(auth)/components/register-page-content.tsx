"use client";

import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Button } from "@components/ui/button";
import { Card, CardHeader } from "@components/ui/card";
import { FormControl } from "@components/ui/form-control";
import { Heading } from "@components/ui/heading";
import { Input } from "@components/ui/input";
import { Link } from "@components/ui/link";
import { MultiStep, useMultiStep } from "@components/ui/multi-step";
import { zodResolver } from "@hookform/resolvers/zod";
import { useDebouncedCallback } from "@hooks/use-debounced-callback";
import { isAxiosError } from "axios";
import {
    AlertTriangleIcon,
    ArrowLeft,
    ArrowRight,
    CheckIcon,
    Eye,
    EyeClosed,
    LogInIcon,
} from "lucide-react";
import { signIn } from "next-auth/react";
import {
    Controller,
    FormProvider,
    useForm,
    useFormContext,
    useFormState,
    useWatch,
} from "react-hook-form";
import type { TODO } from "src/core/types";
import { cn } from "src/core/utils/components";
import { readFirstTouchFromDocument } from "src/lib/attribution/first-touch";
import { checkForEmailExistence, registerUser } from "src/lib/auth/fetchers";
import { z } from "zod";

import { OAuthButtons } from "./oauth";

// Shared between the zod schema and the Sign up button's synchronous validity
// check, so the two can't drift.
const NAME_REGEX = /^[\p{L}\s'-]+$/u;
const PASSWORD_REGEX = /^(?=.*[A-Z])(?=.*\d)(?=.*[\W_]).+$/;
const DISPOSABLE_EMAIL_MESSAGE =
    "Disposable email addresses cannot be used to sign up. Use your work email.";

const GetStarted = () => {
    const multiStep = useMultiStep();
    const form = useFormContext<z.infer<typeof formSchema>>();
    // A GitHub/GitLab/Google sign-up refused for a disposable address comes
    // back here from the OAuth callback with the reason.
    const refusedReason = useSearchParams().get("reason");
    // Subscribe this component to the email field's state. The input is
    // uncontrolled (value={undefined} + defaultValue), so typing never
    // re-renders React on its own — setValue updates the RHF store silently.
    // We must READ errors/dirtyFields off useFormState (not just call it) so the
    // proxy actually registers the subscription; otherwise Continue stays stuck
    // disabled until an unrelated re-render (e.g. Fast Refresh) recomputes it.
    const { errors: formErrors, dirtyFields } = useFormState({
        control: form.control,
        name: "email",
    });

    const isEmailInvalid = !!formErrors.email;
    const isEmailFilled = !!dirtyFields.email;

    const debouncedCallback = useDebouncedCallback((email: string) => {
        form.setValue("email", email, {
            shouldValidate: true,
            shouldDirty: true,
            shouldTouch: true,
        });
    });

    return (
        <div className="flex flex-col gap-6">
            <div className="flex flex-col gap-2">
                <Heading variant="h2">Get Started Now</Heading>

                <p className="text-text-secondary text-sm">
                    Start automating reviews in minutes and save hours every
                    sprint!
                </p>
            </div>

            {refusedReason === "disposable-email" && (
                <Card className="bg-danger/10 text-sm">
                    <CardHeader className="flex-row items-center gap-4">
                        <AlertTriangleIcon className="text-danger size-5" />
                        <span>{DISPOSABLE_EMAIL_MESSAGE}</span>
                    </CardHeader>
                </Card>
            )}

            <OAuthButtons isSignUp />

            <div className="mt-4 flex w-full flex-row items-center">
                <hr className="flex-1 border-[#6A57A433]" />
                <p className="text-text-secondary px-6 text-[13px]">
                    Or sign up with
                </p>
                <hr className="flex-1 border-[#6A57A433]" />
            </div>

            <form
                className="flex w-full flex-col gap-4"
                onSubmit={(ev) => {
                    ev.preventDefault();
                    multiStep.navigateTo("with-email");
                }}>
                <Controller
                    name="email"
                    control={form.control}
                    render={({ field, fieldState, formState }) => (
                        <FormControl.Root>
                            <FormControl.Label htmlFor={field.name}>
                                Email
                            </FormControl.Label>

                            <FormControl.Input>
                                <Input
                                    {...field}
                                    value={undefined}
                                    id={field.name}
                                    type="email"
                                    defaultValue={field.value}
                                    placeholder="Enter a corporate email address"
                                    error={fieldState.error}
                                    autoCapitalize="none"
                                    autoCorrect="off"
                                    autoComplete="email"
                                    onChange={(ev) =>
                                        debouncedCallback(ev.target.value)
                                    }
                                    disabled={
                                        formState.isSubmitting || field.disabled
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
                    rightIcon={<ArrowRight />}
                    disabled={!isEmailFilled || isEmailInvalid}>
                    Continue
                </Button>
            </form>

            <p className="text-text-secondary text-center text-xs">
                By creating an account, you agree to our{" "}
                <Link target="_blank" href="https://kodus.io/en/terms-of-use/">
                    Terms of Service
                </Link>{" "}
                and{" "}
                <Link
                    target="_blank"
                    href="https://kodus.io/en/privacy-policy/">
                    Privacy Policy
                </Link>
                .
            </p>
        </div>
    );
};

const WithEmail = () => {
    const multiStep = useMultiStep();
    const form = useFormContext<z.infer<typeof formSchema>>();

    const [typePassword, setTypePassword] = useState<"text" | "password">(
        "password",
    );

    // useWatch (the reactive hook) reliably re-renders on every value change.
    // The form.watch() method proved unreliable here after a package bump — it
    // stopped re-rendering this step, freezing the derived button state.
    const [name, password, confirmPassword] = useWatch({
        control: form.control,
        name: ["name", "password", "confirmPassword"],
    });
    const passwordRules = useMemo(
        () => ({
            hasEightChars: {
                text: "8 characters",
                valid: password?.split("").length >= 8,
            },
            hasUppercaseLetter: {
                text: "1 uppercase letter",
                valid: /[A-Z]/.test(password),
            },
            hasNumber: {
                text: "1 number",
                valid: /\d/.test(password),
            },
            hasSymbol: {
                text: "1 symbol",
                valid: /[^a-zA-Z0-9\s]/.test(password),
            },
        }),
        [password],
    );

    // Compute the button's validity synchronously from the watched values.
    // handleSubmit still runs the full async validation (incl. the email
    // existence check) on click, so this only gates the enabled state.
    const { isSubmitting: isFormSubmitting } = useFormState({
        control: form.control,
    });

    const isFormValid =
        !!name?.trim() &&
        NAME_REGEX.test(name.trim()) &&
        (password?.length ?? 0) >= 8 &&
        PASSWORD_REGEX.test(password ?? "") &&
        !!confirmPassword &&
        password === confirmPassword;

    const onSubmit = form.handleSubmit(async (data) => {
        try {
            const { name, password, email } = data;

            await registerUser({
                name,
                email,
                password,
                firstTouch: readFirstTouchFromDocument(),
            });

            await signIn("credentials", {
                email,
                password,
                redirect: true,
                redirectTo: "/setup",
            });
        } catch (err: TODO) {
            if (err?.response?.status === 409) {
                if (err?.response?.data?.error_key === "DUPLICATE_USER_EMAIL") {
                    form.setError("email", {
                        message:
                            "An account using this email address is already registered.",
                    });
                    // The email field is on the first step; this one does not
                    // show it.
                    multiStep.back();
                }
            }
            // Fixed text, never the response body. Only when the field still
            // holds the address that was refused: a late answer must not mark
            // an email the user has since changed.
            if (
                err?.response?.data?.error_key === "DISPOSABLE_EMAIL" &&
                form.getValues("email") === data.email
            ) {
                form.setError("email", {
                    message: DISPOSABLE_EMAIL_MESSAGE,
                });
                multiStep.back();
            }
        }
    });

    return (
        <div className="flex flex-col gap-10">
            <Button
                size="sm"
                variant="helper"
                className="text-xs"
                leftIcon={<ArrowLeft />}
                onClick={() => multiStep.back()}>
                Back to Sign Up
            </Button>

            <div className="flex flex-col gap-2">
                <Heading variant="h2">Sign up with e-mail</Heading>

                <p className="text-text-secondary text-sm">
                    Start automating reviews in minutes and save hours every
                    sprint!
                </p>
            </div>

            <form className="flex flex-col gap-6" onSubmit={onSubmit}>
                <Controller
                    name="name"
                    control={form.control}
                    render={({ field, fieldState, formState }) => (
                        <FormControl.Root>
                            <FormControl.Label htmlFor={field.name}>
                                How can we call you?
                            </FormControl.Label>

                            <FormControl.Input>
                                <Input
                                    {...field}
                                    id={field.name}
                                    placeholder="Enter your name"
                                    error={fieldState.error}
                                    autoCapitalize="none"
                                    autoCorrect="off"
                                    autoComplete="given-name"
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
                                    placeholder="Create your password"
                                    error={fieldState.error}
                                    autoCapitalize="none"
                                    autoCorrect="off"
                                    autoComplete="off"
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
                                                setTypePassword(
                                                    (typePassword) =>
                                                        typePassword ===
                                                        "password"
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
                                <span>You must have at least:</span>
                                <div className="flex flex-row flex-wrap gap-1">
                                    {Object.values(passwordRules).map(
                                        (rule, index) => (
                                            <div
                                                key={index}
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
                                        ),
                                    )}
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
                                    autoComplete="off"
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
                    disabled={!isFormValid}
                    rightIcon={<LogInIcon />}
                    loading={isFormSubmitting}>
                    Sign up
                </Button>

                <p className="text-text-secondary mt-4 text-center text-xs">
                    By creating an account, you agree to our{" "}
                    <Link
                        target="_blank"
                        href="https://kodus.io/en/terms-of-use/">
                        Terms of Service
                    </Link>{" "}
                    and{" "}
                    <Link
                        target="_blank"
                        href="https://kodus.io/en/privacy-policy/">
                        Privacy Policy
                    </Link>
                    .
                </p>
            </form>
        </div>
    );
};

const formSchema = z
    .object({
        name: z
            .string()
            .trim()
            .min(1, {
                error: "Enter your name",
            })
            .regex(NAME_REGEX, {
                error: "Name can only contain letters, spaces, hyphens and apostrophes",
            }),
        email: z
            .email({
                error: "Invalid email address",
            })
            .min(1, {
                error: "Enter your email",
            })
            .refine(
                (email) => {
                    const [, domain] = email.split("@");
                    return (
                        domain &&
                        ![
                            "gmail.com",
                            "hotmail.com",
                            "hotmail.com.br",
                            "outlook.com",
                            "outlook.com.br",
                            "yahoo.com",
                        ].includes(domain.toLowerCase())
                    );
                },
                {
                    error: "Please use a corporate email address",
                },
            )
            .refine(async (email) => {
                try {
                    await checkForEmailExistence(email);
                    return true;
                } catch (error) {
                    // Only a 409 means the email is genuinely taken. Any other
                    // failure (timeout, 5xx, network) must not lock the user out
                    // of sign-up, so treat it as available and let submit surface
                    // a real error if needed.
                    if (isAxiosError(error) && error.response?.status === 409) {
                        return false;
                    }
                    return true;
                }
            }, "The email is already in use"),
        password: z
            .string({
                error: (issue) =>
                    issue.input === undefined ? "Enter a password" : undefined,
            })
            .min(8, {
                error: "Invalid password",
            })
            .regex(PASSWORD_REGEX, {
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

export const RegisterPageContent = () => {
    const form = useForm<z.infer<typeof formSchema>>({
        // Zod 4's parseAsync always runs with `async: true`; resolvers 7 types the
        // second argument as Zod 4's ParseContext, which has no `async` key.
        resolver: zodResolver(formSchema, undefined, { mode: "async" }),
        mode: "all",
        defaultValues: {
            name: "",
            email: "",
            password: "",
            confirmPassword: "",
        },
    });

    // When an on-screen keyboard opens, the focused field can end up behind
    // it. iOS Safari and Chrome for Android shrink only the visual viewport,
    // so scrollIntoView() sees nothing clipped; scroll the form's scroll
    // column by however far the field sits outside the visible area instead
    // (below it, or above it when the browser's own reveal overshoots).
    // Only on a shrink, so a later URL-bar or rotation resize does not snap
    // the column back to a field that still has focus.
    useEffect(() => {
        const viewport = window.visualViewport;
        const target = viewport ?? window;
        const visibleTop = () => (viewport ? viewport.offsetTop : 0);
        const visibleBottom = () =>
            viewport
                ? viewport.offsetTop + viewport.height
                : window.innerHeight;
        let previousBottom = visibleBottom();

        const onResize = () => {
            const bottom = visibleBottom();
            const shrank = bottom < previousBottom;
            previousBottom = bottom;
            if (!shrank) return;

            const active = document.activeElement;
            if (!(active instanceof HTMLInputElement)) return;

            let scroller = active.parentElement;
            while (
                scroller &&
                !(
                    /auto|scroll/.test(getComputedStyle(scroller).overflowY) &&
                    scroller.scrollHeight > scroller.clientHeight
                )
            ) {
                scroller = scroller.parentElement;
            }
            if (!scroller) return;

            // Measure against the part of the scroll column that is actually
            // on screen: the column can end before the viewport edge (page
            // padding), so measuring against the viewport alone left the
            // field's bottom border clipped by the column.
            const columnRect = scroller.getBoundingClientRect();
            const bandTop = Math.max(visibleTop(), columnRect.top);
            const bandBottom = Math.min(bottom, columnRect.bottom);

            // Positive scrolls the column down, negative up; 16px of margin
            // either way so the field is not flush with the edge.
            const rect = active.getBoundingClientRect();
            const below = rect.bottom - bandBottom;
            const above = rect.top - bandTop;
            if (below <= 0 && above >= 0) return;
            scroller.scrollTop += below > 0 ? below + 16 : above - 16;
        };

        target.addEventListener("resize", onResize);
        return () => target.removeEventListener("resize", onResize);
    }, []);

    return (
        <FormProvider {...form}>
            <MultiStep
                initialStep="get-started"
                steps={{
                    "get-started": GetStarted,
                    "with-email": WithEmail,
                }}
            />
        </FormProvider>
    );
};
