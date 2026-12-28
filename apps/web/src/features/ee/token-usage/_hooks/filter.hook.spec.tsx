/** @jest-environment jsdom */
import { act, renderHook } from "@testing-library/react";

import { useTokenUsageFilters } from "./filter.hook";

const mockReplace = jest.fn();
jest.mock("next/navigation", () => ({
    useRouter: () => ({ replace: mockReplace }),
    usePathname: () => "/token-usage",
    useSearchParams: () => new URLSearchParams(window.location.search),
}));

it("keeps model-only changes local without losing a date deep link", () => {
    window.history.replaceState(
        null,
        "",
        "/token-usage?start=2026-01-01&models=a#chart",
    );
    const { result } = renderHook(() => useTokenUsageFilters(["a", "b"]));
    expect(result.current.selectedModels).toEqual(["a"]);
    act(() => result.current.handleModelChange("b"));
    expect(window.location.search).toBe("?start=2026-01-01");
    act(() => result.current.handleModelChange("a"));
    expect(window.location.search).toBe("?start=2026-01-01&models=b");
    expect(window.location.hash).toBe("#chart");
    expect(mockReplace).not.toHaveBeenCalled();
});
