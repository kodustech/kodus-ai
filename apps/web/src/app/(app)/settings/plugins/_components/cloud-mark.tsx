import Image from "next/image";
import type { Provider } from "@services/security-scans/cloud";

export function CloudMark({ provider }: { provider: Provider }) {
    const size = provider === "aws" ? 34 : 26;
    return (
        <span
            aria-hidden
            className="grid size-10 shrink-0 place-items-center rounded-xl bg-white">
            <Image
                unoptimized
                width={size}
                height={size}
                src={`/assets/images/cloud/${provider}.svg`}
                alt=""
            />
        </span>
    );
}
