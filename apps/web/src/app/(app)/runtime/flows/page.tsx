import type { Metadata } from "next";
import { ProofFlowsPage } from "./_page-component";

export const metadata: Metadata = {
    title: "Proof · Flows",
    openGraph: { title: "Proof · Flows" },
};

export default function Page() {
    return <ProofFlowsPage />;
}
