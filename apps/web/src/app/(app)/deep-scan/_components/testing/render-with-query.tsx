import type { ReactElement, ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, type RenderOptions } from "@testing-library/react";

/** A client per test: no cache shared between tests, no retry delays. */
export const testQueryClient = () =>
    new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** `render` under a query client, as the app renders every view. */
export function renderWithQuery(
    ui: ReactElement,
    options: RenderOptions & { client?: QueryClient } = {},
) {
    const { client = testQueryClient(), ...rest } = options;
    const Outer = rest.wrapper;
    const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>
            {Outer ? <Outer>{children}</Outer> : children}
        </QueryClientProvider>
    );
    return render(ui, { ...rest, wrapper });
}
