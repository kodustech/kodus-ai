/** @jest-environment node */
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { awsDeployCommand, awsTerminalUrl } from "./cloud-deploy-command";

const setup = {
    id: "c_0123456789abcdef0123456789abcdef",
    provider: "aws" as const,
    region: "sa-east-1",
    account: "123456789012",
    template: { Description: 'it\'s $HOME `id` "!!"', Resources: { A: 1 } },
};

/** Runs the command in a real shell, with an `aws` that writes down its calls. */
function run(signedInTo: string) {
    const dir = mkdtempSync(join(tmpdir(), "kodus-aws-"));
    const log = join(dir, "log");
    writeFileSync(log, "");
    writeFileSync(
        join(dir, "aws"),
        `#!/bin/sh\nif [ "$1" = sts ]; then echo ${signedInTo}; exit; fi\necho "$@" >> ${log}\nwhile [ $# -gt 0 ]; do [ "$1" = --template-file ] && cat "$2" > ${log}.template; shift; done\n`,
    );
    chmodSync(join(dir, "aws"), 0o755);
    const out = execFileSync("bash", ["-c", awsDeployCommand(setup)!], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    }).toString();
    return { out, calls: readFileSync(log, "utf8"), log };
}

it("deploys the template it carries, unchanged, as the connection's stack", () => {
    const { calls, log } = run("123456789012");
    expect(calls).toContain(
        "cloudformation deploy --region sa-east-1 --stack-name kodus-0123456789abcdef0123",
    );
    expect(calls).toContain("--capabilities CAPABILITY_NAMED_IAM");
    expect(JSON.parse(readFileSync(`${log}.template`, "utf8"))).toEqual(
        setup.template,
    );
});

it("creates nothing when the terminal is signed in to another account", () => {
    const { out, calls } = run("999999999999");
    expect(calls).toBe("");
    expect(out).toContain("not signed in to account 123456789012");
});

it("is one line, and needs the account, the region and the template", () => {
    expect(awsDeployCommand(setup)).not.toContain("\n");
    expect(awsDeployCommand({ ...setup, account: undefined })).toBeUndefined();
});

it("opens the terminal in a region that has one", () => {
    expect(awsTerminalUrl("sa-east-1")).toContain("region=sa-east-1");
    expect(awsTerminalUrl("mx-central-1")).toContain("region=us-east-1");
});
