import type { ChatPlace } from "./notices";

/** The chosen one is shown even when Kody no longer sees it. */
export const withPlace = (places: ChatPlace[], chosen?: ChatPlace | null) =>
    !chosen || places.some(({ id }) => id === chosen.id)
        ? places
        : [chosen, ...places];
