import { toCsv } from "@libs/common/utils/csv";

import type { LicenseTableRow } from "./columns";

const HEADER = ["Git ID", "Name", "Type", "PR license", "Git organization"];

const gitOrganization = (row: LicenseTableRow) => {
    if (row.removedFromGit) return "Removed";
    if (row.notInMemberList) return "Not listed";
    return "Member";
};

/** One record per row of the PR licenses table, in the same order. */
export const licenseRowsToCsv = (rows: LicenseTableRow[]) =>
    toCsv(
        HEADER,
        rows.map((row) => [
            String(row.id),
            row.name,
            row.isBot ? "Bot" : "User",
            row.licenseStatus === "active" ? "Assigned" : "Not assigned",
            gitOrganization(row),
        ]),
    );
