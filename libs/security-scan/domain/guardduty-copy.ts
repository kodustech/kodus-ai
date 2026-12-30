/**
 * What a GuardDuty finding type means and what to do first, in plain words.
 * Keyed on the type, a closed vocabulary of AWS, never on the finding's text.
 * A type with no words of its own falls back to its purpose, the part before
 * the colon, so a type AWS adds later still reads as something.
 *
 * Pure and import-free: the web bundles it.
 */
const TYPE = /^[A-Za-z]+:[A-Za-z0-9]+\/[\w.&!-]+$/;

/**
 * The finding type in a Security Hub `Types` entry, which writes it as
 * "TTPs/Initial Access/UnauthorizedAccess:EC2-SSHBruteForce".
 */
export function guardDutyType(types?: readonly string[]): string | undefined {
    for (const entry of types ?? []) {
        const last = entry.slice(entry.lastIndexOf('/') + 1);
        const type = last.replace(/^([A-Za-z]+:[A-Za-z0-9]+)-/, '$1/');
        if (TYPE.test(type)) return type.slice(0, 200);
    }
    return undefined;
}

type Copy = { meaning: string; step: string };
const ENTRIES: [RegExp, Copy][] = [
    [
        /^AttackSequence:/,
        {
            meaning:
                'GuardDuty linked several signals into one attack in progress.',
            step: 'Treat this as an incident today: open the finding, and block the credentials and resources it names while you investigate.',
        },
    ],
    [
        /CredentialExfiltration|CompromisedCredentials/,
        {
            meaning:
                'Credentials of this account were used from somewhere they should not be, which is how a stolen key or server role looks.',
            step: 'If your team does not recognize the caller, deactivate the access key or revoke the role’s sessions, then find how they were taken before you issue new ones.',
        },
    ],
    [
        /MaliciousIPCaller|TorIPCaller|TorClient|TorRelay/,
        {
            meaning:
                'Traffic to or from an address known for attacks, or hidden behind Tor.',
            step: 'If your team does not recognize the activity, deactivate the credentials the finding names and check what they did in CloudTrail.',
        },
    ],
    [
        /AnomalousModelInvocation|CostHarvesting|BedrockLoggingDisabled/,
        {
            meaning:
                'Someone may be using your AI models with your credentials, at your cost.',
            step: 'If your team does not recognize the calls, deactivate the credentials that made them and check for Amazon Bedrock API keys you did not create.',
        },
    ],
    [
        /LoggingDisabled|^Stealth:|^DefenseEvasion:|^DefenseImpairment:/,
        {
            meaning:
                'Logs or protections were turned off, which attackers do to hide what comes next.',
            step: 'Turn the logging back on, then check who turned it off and what they did next.',
        },
    ],
    [
        /^CryptoCurrency:/,
        {
            meaning:
                'A resource is talking to cryptocurrency services, which usually means someone else is using it.',
            step: 'If you do not mine on it, isolate the resource and find how they got in before you replace it.',
        },
    ],
    [
        /^(?:Persistence|PrivilegeEscalation):/,
        {
            meaning:
                'Someone gave themselves more access or a way to come back: a new user, key, role or policy.',
            step: 'Check who made the change. If your team did not, deactivate the new access and the credentials that created it.',
        },
    ],
    [
        /^CredentialAccess:/,
        {
            meaning:
                'Someone may be collecting passwords, keys or secrets from this account.',
            step: 'If your team does not recognize the activity, deactivate the credentials used, then rotate every secret they could read.',
        },
    ],
    [
        /^Exfiltration:/,
        {
            meaning: 'Data may be leaving this account.',
            step: 'If the transfer is not yours, deactivate the credentials used and check what was copied or shared outside the account.',
        },
    ],
    [
        /^(?:Recon|Discovery):/,
        {
            meaning:
                'Someone is mapping what this account has, often the first step of an attack.',
            step: 'Check whether a tool of yours made these calls. If not, deactivate the credentials used and look for what they did next.',
        },
    ],
    [
        /^LateralMovement:/,
        {
            meaning:
                'Someone may be moving from one of your servers to another.',
            step: 'If your team does not recognize the access, isolate both servers and revoke the credentials used between them.',
        },
    ],
    [
        /^(?:Backdoor|Trojan|Execution):/,
        {
            meaning:
                'A resource is behaving as if someone else’s code runs on it.',
            step: 'If you do not recognize the activity, isolate the resource and revoke its role’s sessions before you rebuild it.',
        },
    ],
    [
        /^(?:InitialAccess|UnauthorizedAccess):/,
        {
            meaning: 'Someone may be getting in, or trying to.',
            step: 'If your team does not recognize the access, deactivate the credentials used and close the way in that the finding names.',
        },
    ],
    [
        /^Impact:/,
        {
            meaning:
                'Someone may be changing, destroying or misusing resources in this account.',
            step: 'If your team does not recognize the activity, deactivate the credentials used and check what was changed.',
        },
    ],
];

export function guardDutyCopy(type?: string): Copy | undefined {
    if (!type || !TYPE.test(type)) return undefined;
    return ENTRIES.find(([match]) => match.test(type))?.[1];
}
/** Every step, for the copy guard's tests. */
export const guardDutySteps = () => ENTRIES.map(([, copy]) => copy.step);
