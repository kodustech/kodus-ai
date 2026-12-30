"use client";

import { Link } from "@components/ui/link";
import { useScanModelPrice } from "@services/security-scans/hooks";

/**
 * Said before a scan starts when its USD limit rests on a guessed price: the
 * provider may charge more or less than the limit counts.
 */
export const ScanPriceNote = ({
    teamId,
    modelId,
}: {
    teamId?: string;
    /** Absent: the model Routing picks. */
    modelId?: string;
}) => {
    const { data } = useScanModelPrice(teamId, modelId);
    if (data?.price !== "estimated") return null;

    return (
        <p role="note" className="text-warning text-xs text-pretty">
            Estimated price: the real cost may differ.{" "}
            <Link href="/byok?tab=budget" target="_blank">
                Enter the price
            </Link>
        </p>
    );
};
