import { UserRole, UserStatus } from "@enums";
import { toCsv } from "@libs/common/utils/csv";
import type { MembersSetup } from "@services/setup/types";

const HEADER = ["Name", "Email", "Role", "Status"];

/** "billing_manager" → "Billing Manager", as the Role column shows it. */
export const roleLabel = (role: UserRole) =>
    role
        .toLowerCase()
        .replaceAll("_", " ")
        .replace(/\b\w/g, (c) => c.toUpperCase());

// Worded as the table shows each state (badge, button or placeholder).
const STATUS_LABELS: Record<UserStatus, string> = {
    [UserStatus.ACTIVE]: "Active",
    [UserStatus.INACTIVE]: "Inactive",
    [UserStatus.PENDING]: "Pending",
    [UserStatus.EMAIL_PENDING]: "Email verification pending",
    [UserStatus.AWAITING_APPROVAL]: "Needs approval",
    [UserStatus.REMOVED]: "Removed",
};

/**
 * One record per row of the Workspace members table, in its default order: a
 * column sort applied on screen does not change the file.
 */
export const memberRowsToCsv = (rows: MembersSetup[]) =>
    toCsv(
        HEADER,
        rows.map((row) => [
            row.name,
            row.email,
            roleLabel(row.role),
            row.userStatus
                ? (STATUS_LABELS[row.userStatus] ?? row.userStatus)
                : "",
        ]),
    );
