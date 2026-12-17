function words(text: string) {
    return new Set(
        text
            .normalize('NFKD')
            .replace(/\p{M}/gu, '')
            .toLowerCase()
            .match(/[\p{L}\p{N}]{3,}/gu) ?? [],
    );
}

// Keep at most limit entries, preserving input order on ties. Advisory
// priority breaks ties for dependencies. Only score metadata shown to the model.
export function rankedSample<T>(limit: number, policy = '') {
    const terms = words(policy);
    const best: { value: T; score: number }[] = [];
    return {
        add(value: T, label: string, priority = false) {
            let score = priority ? 1 : 0;
            if (terms.size) {
                for (const token of words(label))
                    if (terms.has(token)) score += 2;
            }
            if (best.length === limit && score <= best[best.length - 1].score)
                return;
            if (best.some((e) => e.value === value)) return;
            best.push({ value, score });
            best.sort((a, b) => b.score - a.score);
            if (best.length > limit) best.pop();
        },
        values: () => best.map((e) => e.value),
    };
}
