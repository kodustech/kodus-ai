"use client";

import type { ReactNode } from "react";
import { Heading } from "@components/ui/heading";
import { Page } from "@components/ui/page";

/** Header for Kody Proof screens. */
export const ProofHeader = ({
    title = "Proof Flows",
    actions,
}: {
    title?: string;
    actions?: ReactNode;
}) => (
    <Page.Header>
        <Heading variant="h1">{title}</Heading>
        {actions && <Page.HeaderActions>{actions}</Page.HeaderActions>}
    </Page.Header>
);
