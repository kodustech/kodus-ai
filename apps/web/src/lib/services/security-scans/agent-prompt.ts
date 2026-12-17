import { fixPrompt } from "@libs/security-scan/domain/repository-checks";

import type { Issue } from "./cloud-issues";

export { fixPrompt };

/** One issue for the developer's own coding agent; see fixPrompt. */
export const agentPrompt = (issue: Issue): string => fixPrompt([issue]);
