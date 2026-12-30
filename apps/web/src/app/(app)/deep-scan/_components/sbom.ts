import type { SecurityScan } from "@services/security-scans/types";

type Report = NonNullable<SecurityScan["applicationReport"]>;

/** Lockfiles not opened, plus those the read budget stopped inside. */
export const unreadLockfiles = (source: Report["sources"][number]) => [
    ...new Set([
        ...(source.lockfilesNotRead ?? []),
        ...(source.packagesCut?.lockfilesCut ?? []),
    ]),
];

export function cyclone(
    source: Report["sources"][number],
    /** A catalog answers for the lookup: the scan did not need OSV. */
    catalog = false,
) {
    const components = new Map<
        string,
        { "type": string; "name": string; "version": string; "bom-ref": string }
    >();
    const dependencies = new Map<string, Set<string>>();
    for (const { parent, name, version } of source.packages) {
        const ref = name + "@" + version;
        components.set(ref, {
            "type": "library",
            name,
            version,
            "bom-ref": ref,
        });
        // A partial inventory may include a package as a parent only.
        // Split at the last @ so scoped npm names retain their namespace.
        if (parent !== "root" && !components.has(parent)) {
            const at = parent.lastIndexOf("@");
            if (at > 0 && at < parent.length - 1) {
                components.set(parent, {
                    "type": "library",
                    "name": parent.slice(0, at),
                    "version": parent.slice(at + 1),
                    "bom-ref": parent,
                });
            }
        }
        const children = dependencies.get(parent) ?? new Set<string>();
        children.add(ref);
        dependencies.set(parent, children);
    }
    return {
        bomFormat: "CycloneDX",
        specVersion: "1.5",
        version: 1,
        metadata: {
            component: {
                "type": "application",
                "name": source.repository.fullName,
                "version": source.repository.revision,
                "bom-ref": "root",
            },
            // What the list did not cover, so a reader of the file sees it.
            properties: [
                {
                    name: "kodus:advisoriesChecked",
                    value: String(catalog || !!source.advisoriesChecked),
                },
                ...(source.packagesCut?.notListed
                    ? [
                          {
                              name: "kodus:packagesNotListed",
                              value: String(source.packagesCut.notListed),
                          },
                      ]
                    : []),
                ...(unreadLockfiles(source).length
                    ? [
                          {
                              name: "kodus:lockfilesNotRead",
                              value: unreadLockfiles(source).join(";"),
                          },
                      ]
                    : []),
                ...(source.manifestsWithoutLock?.length
                    ? [
                          {
                              name: "kodus:manifestsWithoutLockfile",
                              value: source.manifestsWithoutLock.join(";"),
                          },
                      ]
                    : []),
            ],
        },
        components: [...components.values()],
        dependencies: [...dependencies]
            .filter(([ref]) => ref === "root" || components.has(ref))
            .map(([ref, children]) => ({ ref, dependsOn: [...children] })),
    };
}
export function sourceKey(repo: Report["sources"][number]["repository"]) {
    return JSON.stringify([repo.platform, repo.host, repo.id || repo.fullName]);
}
export function sharedPackages(report: Report) {
    const names = new Map<string, string>();
    const duplicates = new Set<string>();
    for (const { repository: r } of report.sources) {
        const key = sourceKey(r);
        if (names.has(r.fullName) && names.get(r.fullName) !== key)
            duplicates.add(r.fullName);
        names.set(r.fullName, key);
    }
    const labels = new Map(
        report.sources.map(({ repository: r }) => [
            sourceKey(r),
            duplicates.has(r.fullName)
                ? r.fullName +
                  " (" +
                  [r.platform, r.host, r.id].filter(Boolean).join(" / ") +
                  ")"
                : r.fullName,
        ]),
    );

    const users = new Map<string, Set<string>>();
    for (const source of report.sources)
        for (const pkg of source.packages) {
            const id = pkg.name + "@" + pkg.version;
            const repos = users.get(id) ?? new Set<string>();
            repos.add(sourceKey(source.repository));
            users.set(id, repos);
        }
    return [...users]
        .filter(([, repos]) => repos.size > 1)
        .map(
            ([id, keys]) =>
                [
                    id,
                    new Set([...keys].map((key) => labels.get(key)!)),
                ] as const,
        );
}
