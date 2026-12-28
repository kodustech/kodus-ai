const CONNECTIONS_READ_AT_ONCE = 3;
export const inBatches = async <T, R>(
    items: T[],
    read: (item: T) => Promise<R>,
): Promise<R[]> => {
    const results: R[] = [];
    for (let i = 0; i < items.length; i += CONNECTIONS_READ_AT_ONCE) {
        results.push(
            ...(await Promise.all(
                items.slice(i, i + CONNECTIONS_READ_AT_ONCE).map(read),
            )),
        );
    }
    return results;
};
