import { ruleIssues, type RuleCopy, type Source } from "./agent-issues";
import type { Issue } from "./cloud-issues";

/**
 * Our words for each rule: the report carries a rule id, a place and facts
 * we wrote, never text from the repository's files.
 */
const RULES: RuleCopy = {
    "container-privileged": {
        title: "Container runs privileged",
        source: "Whoever gets into the container controls the host it runs on",
        fix: "Remove privileged: true. If the container needs one thing from the host, grant only that (one capability, one device), and run it on a dedicated node.",
    },
    "container-docker-socket": {
        title: "Container mounts the Docker socket",
        source: "The socket starts containers as root on the host: owning the container owns the machine",
        fix: "Remove the socket mount. For builds, use a rootless builder (BuildKit rootless, Kaniko); for monitoring, a read-only API proxy that allows only the calls it needs.",
    },
    "container-host-namespace": {
        title: "Container shares the host's network or processes",
        source: "It sees the host's traffic, ports or processes, and other containers' too",
        fix: "Remove the host setting (hostNetwork, hostPID, hostIPC, network_mode: host) and publish only the ports the service needs.",
    },
    "container-host-path": {
        title: "Container mounts a host directory",
        source: "It reads, and can change, files that belong to the host",
        fix: "Use a volume or a ConfigMap/Secret instead. If the host path is really needed, mount it read-only and as narrow as possible.",
    },
    "container-capabilities": {
        title: "Container gets powerful Linux capabilities",
        source: "Capabilities like SYS_ADMIN or NET_ADMIN are close to running privileged",
        fix: "Drop ALL capabilities and add back only the one the process needs (often NET_BIND_SERVICE, or none).",
    },
    "container-privilege-escalation": {
        title: "Container allows privilege escalation",
        source: "A process inside can become root through setuid binaries",
        fix: "Set allowPrivilegeEscalation: false in the container's securityContext.",
    },
    "container-runs-as-root": {
        title: "Container runs as root",
        source: "A flaw in the app gives root inside the container, one step from the host",
        fix: "Add a USER with a non-root user in the final stage of the Dockerfile (many images ship one, like node), or set runAsNonRoot: true and a runAsUser in the pod's securityContext. Check the app does not write to root-owned paths.",
    },
    "container-no-limits": {
        title: "Container has no memory limit",
        source: "One leak or traffic spike can take memory from everything else on the node",
        fix: "Set resources.limits.memory (and requests) from what the container uses today, with some headroom.",
    },
    "dockerfile-remote-script": {
        title: "Build runs a script downloaded from the internet",
        source: "Whoever controls that URL runs code in your build and your image",
        fix: "Download the file, check its checksum (sha256sum -c), then run it. Better: install the tool from a package manager with a pinned version.",
    },
    "dockerfile-add-url": {
        title: "ADD fetches a URL without a checksum",
        source: "The file can change on the server and your image changes with it",
        fix: "Add --checksum=sha256:<digest> to the ADD line, or download and verify it in a RUN step.",
    },
};

/** One issue per container rule, with each place it was found. */
export const containerIssues = (sources: Source[]): Issue[] =>
    ruleIssues(sources, (s) => s.containerRisks, RULES, "container");
