import type { Setup } from "./cloud-authorization";

export const stackName = (setup: Pick<Setup, "id">) =>
    "kodus-" + setup.id.slice(2, 22);

/** As one shell word, whatever it holds. */
const quoted = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";

/**
 * The CloudFormation deploy as one line to paste in the AWS terminal: the
 * template travels in it, so there is no file to download. It creates or
 * updates the same stack as the console steps, and does nothing when the
 * terminal is signed in to another account.
 */
export function awsDeployCommand(setup: Setup): string | undefined {
    const { account, region, template } = setup;
    if (!account || !region || !template) return undefined;
    const file = `/tmp/${stackName(setup)}.json`;
    return [
        `if [ "$(aws sts get-caller-identity --query Account --output text)" = ${quoted(account)} ]; then`,
        `printf %s ${quoted(JSON.stringify(template))} > ${file} &&`,
        `aws cloudformation deploy --region ${quoted(region)} --stack-name ${stackName(setup)} --template-file ${file} --capabilities CAPABILITY_NAMED_IAM --no-fail-on-empty-changeset;`,
        `else echo ${quoted(`Nothing was created: this terminal is not signed in to account ${account}.`)}; fi`,
    ].join(" ");
}

/** The regions offered that have no CloudShell: any other one opens it. */
const NO_TERMINAL = new Set(["mx-central-1"]);

/** The command names its own region, so where the terminal runs is free. */
export function awsTerminalUrl(region = "us-east-1") {
    const at = NO_TERMINAL.has(region) ? "us-east-1" : region;
    return `https://${at}.console.aws.amazon.com/cloudshell/home?region=${at}`;
}
