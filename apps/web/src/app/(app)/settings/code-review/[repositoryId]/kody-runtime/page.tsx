import { redirect } from "next/navigation";

export default async function KodyRuntimeRepositoryRoute({
    params,
}: {
    params: Promise<{ repositoryId: string }>;
}) {
    const { repositoryId } = await params;
    redirect(
        `/settings/code-review/${encodeURIComponent(repositoryId)}/routing#runtime-routing`,
    );
}
