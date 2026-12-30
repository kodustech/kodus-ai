import {
    repositoryFilter,
    repositoryKey,
    repositoryOfKey,
} from "./repository-filter";

const github = {
    id: "7",
    platform: "github",
    host: "github.com",
    name: "shop",
};
const gitlab = {
    id: "7",
    platform: "gitlab",
    host: "gitlab.com",
    name: "billing",
};

it("restores unambiguous legacy links and keeps one option for renamed repositories", () => {
    const filter = repositoryFilter(
        [github, { ...github, name: "old-name" }],
        "7",
    );
    expect(filter.value).toBe(repositoryKey(github));
    expect(filter.options).toEqual([{ id: filter.value, fullName: "shop" }]);
});

it("selects only one instance for colliding provider IDs", () => {
    const filter = repositoryFilter([github, gitlab], repositoryKey(gitlab));
    expect(filter.options).toHaveLength(2);
    expect(
        [github, gitlab].filter((r) => repositoryKey(r) === filter.value),
    ).toEqual([gitlab]);
});

it("keeps missing and ambiguous legacy selections clearable without matching other repos", () => {
    for (const repos of [[], [github, gitlab]]) {
        const filter = repositoryFilter(repos, "7");
        expect(filter.options).toContainEqual({ id: "7", fullName: "7" });
        expect(repos.some((r) => repositoryKey(r) === filter.value)).toBe(
            false,
        );
    }
});

it("keeps repositories without a known host apart by name", () => {
    const a = { id: "7", name: "shop" };
    const b = { id: "7", name: "billing" };
    expect(repositoryKey(a)).not.toBe(repositoryKey(b));
    expect(repositoryKey(a)).toBe(repositoryKey({ ...a }));
});

it("restores a link saved with the earlier host-less composite key", () => {
    const filter = repositoryFilter(
        [{ id: "9", name: "legacy" }],
        JSON.stringify(["", "", "9"]),
    );
    const key = '["unknown-instance","legacy","9"]';
    expect(filter).toEqual({
        value: key,
        options: [{ id: key, fullName: "legacy" }],
    });
});

it("names the repository of a filter key, for its own scans", () => {
    const repository = { platform: "GITHUB", host: "github.com", id: "7" };
    expect(repositoryOfKey(repositoryKey(repository))).toEqual(repository);
    // No instance known, or an older link: the id alone.
    expect(
        repositoryOfKey(JSON.stringify(["unknown-instance", "a", "7"])),
    ).toEqual({ id: "7" });
    expect(repositoryOfKey("7")).toEqual({ id: "7" });
    expect(repositoryOfKey("")).toBeUndefined();
});

it("never shows the key of a repository that is not in the list yet", () => {
    const key = repositoryKey({
        platform: "GITHUB",
        host: "github.com",
        id: "7",
    });
    expect(repositoryFilter([], key).options).toEqual([
        { id: key, fullName: "Selected repository" },
    ]);
});
