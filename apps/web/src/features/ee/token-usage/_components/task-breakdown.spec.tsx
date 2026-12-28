/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { TooltipProvider } from "@components/ui/tooltip";
import type {
    ModelPricingInfo,
    UsageByTaskAreaResultContract,
} from "@services/usage/types";
import { render, screen, within } from "@testing-library/react";

import { TaskBreakdown } from "./task-breakdown";

const model = "model-a";
const pricing: Record<string, ModelPricingInfo> = {
    [model]: {
        id: model,
        pricing: {
            input: { default: 0.000002 },
            output: { default: 0.000005 },
            cacheRead: { default: 0 },
            cacheWrite: { default: 0 },
            prompt: 0.000002,
            completion: 0.000005,
            internal_reasoning: 0.000005,
        },
    },
};

const usage = (task: string, area: string): UsageByTaskAreaResultContract => ({
    task,
    area,
    model,
    input: 8_000,
    output: 2_000,
    total: 10_000,
    outputReasoning: 0,
});

it("shows Runtime token spend with Code Review and PR Summary in the existing task breakdown", () => {
    render(
        <TooltipProvider>
            <TaskBreakdown
                rows={[
                    usage("codeReview", "review"),
                    usage("prSummary", "summary"),
                    usage("runtime", "other"),
                ]}
                selectedModels={[model]}
                pricing={pricing}
            />
        </TooltipProvider>,
    );

    expect(screen.getByText("Where tokens go")).toBeInTheDocument();
    expect(
        screen.getByRole("button", { name: /Code Review/ }),
    ).toBeInTheDocument();
    expect(
        screen.getByRole("button", { name: /PR Summary/ }),
    ).toBeInTheDocument();
    const runtime = screen.getByRole("button", { name: /^Proof/ });
    expect(within(runtime).getByText("10.0K")).toBeInTheDocument();
    expect(within(runtime).getByText("$0.03")).toBeInTheDocument();
});

it("shows recorded gateway spend even without catalog pricing", () => {
    const row = {
        ...usage("codeReview", "review"),
        kodusCost: {
            input: 0.25,
            output: 0.5,
            cacheRead: 0,
            cacheWrite: 0,
            total: 0.75,
        },
    };
    render(
        <TooltipProvider>
            <TaskBreakdown rows={[row]} selectedModels={[model]} pricing={{}} />
        </TooltipProvider>,
    );
    const review = screen.getByRole("button", { name: /Code Review/ });
    expect(within(review).getByText("$0.75")).toBeInTheDocument();
});

it("shows an unavailable gateway rate as unknown even with public pricing", () => {
    const row = {
        ...usage("codeReview", "review"),
        kodusPricingMissing: true,
        kodusCost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    render(
        <TooltipProvider>
            <TaskBreakdown rows={[row]} selectedModels={[model]} pricing={pricing} />
        </TooltipProvider>,
    );
    const review = screen.getByRole("button", { name: /Code Review/ });
    expect(within(review).getByText("—")).toBeInTheDocument();
});
