import Image from "next/image";

export const kodyPoses = [
    "welcome",
    "searching",
    "celebrating",
    "sleeping",
    "disconnected",
    "reading",
    "shield",
    "chasing-bug",
    "writing",
] as const;

export type KodyPose = (typeof kodyPoses)[number];

const sizes = { sm: 64, md: 96, lg: 160 } as const;

export function KodyIllustration({
    pose,
    size = "md",
}: {
    pose: KodyPose;
    size?: keyof typeof sizes;
}) {
    return (
        <Image
            src={`/assets/images/kody/poses/${pose}.webp`}
            alt=""
            loading="eager"
            width={sizes[size]}
            height={sizes[size]}
            unoptimized
            className="h-auto max-w-full"
        />
    );
}
