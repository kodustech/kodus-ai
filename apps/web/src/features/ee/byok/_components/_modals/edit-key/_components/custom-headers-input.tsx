import { Button } from "@components/ui/button";
import { FormControl } from "@components/ui/form-control";
import { Input } from "@components/ui/input";
import { useSuspenseGetLLMProviders } from "@services/organizationParameters/hooks";
import { Plus, Trash2 } from "lucide-react";
import { useFieldArray, useFormContext } from "react-hook-form";

import { MAX_CUSTOM_HEADERS, type EditKeyForm } from "../_types";

export const ByokCustomHeadersInput = () => {
    const form = useFormContext<EditKeyForm>();
    const { providers } = useSuspenseGetLLMProviders();

    const provider = form.watch("provider");
    const foundProvider = providers.find((p) => p.id === provider);

    // Same gate as ByokBaseURLInput: only providers that accept or require a
    // custom baseURL expose custom headers.
    const { fields, append, remove } = useFieldArray({
        control: form.control,
        name: "customHeaders",
    });

    if (!(foundProvider?.acceptsBaseUrl ?? foundProvider?.requiresBaseUrl)) {
        return null;
    }

    const rowErrors = form.formState.errors.customHeaders;
    const arrayErrorMessage =
        typeof rowErrors?.message === "string" ? rowErrors.message : undefined;

    return (
        <FormControl.Root>
            <div className="flex items-center justify-between gap-2">
                <FormControl.Label>
                    Custom headers (optional)
                </FormControl.Label>
                <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={fields.length >= MAX_CUSTOM_HEADERS}
                    onClick={() => append({ name: "", value: "" })}>
                    <Plus />
                    Add header
                </Button>
            </div>

            {fields.length > 0 && (
                <div className="flex flex-col gap-2">
                    {fields.map((item, index) => {
                        const isSaved = Boolean(
                            form.watch(`customHeaders.${index}.saved`),
                        );
                        const nameError = rowErrors?.[index]?.name;
                        const valueError = rowErrors?.[index]?.value;

                        return (
                            <div
                                key={item.id}
                                className="grid grid-cols-[1fr_1fr_auto] items-start gap-2">
                                <div>
                                    <Input
                                        size="md"
                                        placeholder="CommandCode-Session-Id"
                                        error={nameError}
                                        {...form.register(
                                            `customHeaders.${index}.name`,
                                        )}
                                    />
                                    {nameError?.message && (
                                        <p className="mt-1 text-xs text-red-500">
                                            {nameError.message}
                                        </p>
                                    )}
                                </div>

                                <div>
                                    <Input
                                        size="md"
                                        type="password"
                                        autoComplete="off"
                                        placeholder={
                                            isSaved
                                                ? "Saved (leave blank to keep)"
                                                : "{{session_id}}"
                                        }
                                        error={valueError}
                                        {...form.register(
                                            `customHeaders.${index}.value`,
                                        )}
                                    />
                                    {valueError?.message && (
                                        <p className="mt-1 text-xs text-red-500">
                                            {valueError.message}
                                        </p>
                                    )}
                                </div>

                                <Button
                                    type="button"
                                    variant="cancel"
                                    size="icon-sm"
                                    aria-label={`Remove custom header ${index + 1}`}
                                    onClick={() => remove(index)}>
                                    <Trash2 />
                                </Button>
                            </div>
                        );
                    })}
                </div>
            )}

            <FormControl.Helper>
                {
                    "Extra HTTP headers sent only to a custom base URL. Values are encrypted at rest and support {{session_id}} for a stable opaque session id. Auth and reserved headers (Authorization, x-api-key, Host, etc.) are blocked."
                }
            </FormControl.Helper>

            {arrayErrorMessage && (
                <FormControl.Error>{arrayErrorMessage}</FormControl.Error>
            )}
        </FormControl.Root>
    );
};
