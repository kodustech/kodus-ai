/**
 * What a specialist in each stack knows about how attacks chain there, in
 * Kodus's words. Picked by what the scan saw (the account read, the
 * repository's declarations), never loaded from the repository or the web:
 * a skill read from there is code the customer's attacker could write.
 */
export type Stack = 'aws' | 'gcp' | 'azure' | 'terraform' | 'kubernetes';

const BRIEFS: Record<Stack, string> = {
    aws: 'AWS: a public S3 bucket or a bucket policy with Principal "*" exposes whatever the code writes there; an SSRF that reaches 169.254.169.254 on an instance without IMDSv2 hands out the role credentials; an access key written in the repository acts with its IAM user\'s policies, which are often wider than the code needs; a security group open to 0.0.0.0/0 on a database or admin port turns a leaked password into access; Lambda and ECS environment variables are readable by whoever can read the function configuration.',
    gcp: "Google Cloud: a bucket granted to allUsers or allAuthenticatedUsers is public; a service account JSON key in the repository acts with that account's roles until the key is deleted; an SSRF that reaches metadata.google.internal hands out the instance's service account token; a Cloud Run or Cloud Functions service deployed with allow-unauthenticated is reachable by anyone; a firewall rule from 0.0.0.0/0 to a database port exposes it.",
    azure: 'Azure: a storage account or container with public blob access exposes its data; an AccountKey or SAS token in the repository grants the storage account until rotated; an SSRF that reaches 169.254.169.254 with the Metadata header returns managed identity tokens; a network security group open to the internet on a management port exposes the host.',
    terraform:
        'Terraform: the fix for a cloud resource belongs in the .tf file that declares it, or the next apply puts the problem back; a resource declared public in code is public in every environment that applies it; terraform.tfstate and .tfvars files hold real values and secrets, so a committed one is a leak.',
    kubernetes:
        "Kubernetes: a privileged container, hostPath mount or host network turns a bug in the app into control of the node; a pod that mounts its service account token lets an attacker who runs code in it call the Kubernetes API with that account's rights; an SSRF from a pod can reach in-cluster services that trust the network.",
};

/** The stacks the scan saw, from the account read and the declarations. */
export function stacksOf(input: {
    /** The cloud of each account read. */
    accounts?: readonly ('aws' | 'gcp' | 'azure')[];
    kinds: string[];
    paths: string[];
}): Stack[] {
    const has = (re: RegExp) => input.kinds.some((k) => re.test(k));
    const stacks: Stack[] = [];
    const cloud = (name: 'aws' | 'gcp' | 'azure') =>
        !!input.accounts?.includes(name);
    if (cloud('aws') || has(/^aws_/)) stacks.push('aws');
    if (cloud('gcp') || has(/^google_/)) stacks.push('gcp');
    if (cloud('azure') || has(/^azurerm_/)) stacks.push('azure');
    if (input.paths.some((p) => /\.tf$/.test(p))) stacks.push('terraform');
    if (
        has(
            /^(Deployment|StatefulSet|DaemonSet|Pod|CronJob|Job|Helm|ReplicaSet)$/,
        )
    )
        stacks.push('kubernetes');
    return stacks;
}

export const briefsFor = (stacks: Stack[]) => stacks.map((s) => BRIEFS[s]);
