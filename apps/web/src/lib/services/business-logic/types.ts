/** Mirrors `BusinessLogicStatus` in libs/agents/business-validation/runs/insights.ts. */
export type BusinessLogicStatus = {
    state: "working" | "paused" | "idle";
    lastTaskRead?: { id: string; tracker: string; at: string };
    paused?: { tracker: string; since: string; uncheckedPullRequests: number };
    stats: {
        pullRequestsChecked: number;
        metRate?: number;
        agreedRate?: number;
        couldntRead: number;
        couldntReadByReason: Record<string, number>;
    };
    pointsElsewhere?: { pullRequests: number; kind: string };
};

export type TaskSourceOption = {
    integrationId: string;
    name: string;
    kind: "managed" | "custom";
    /** Read under "every connected tracker", not only when picked. */
    inAuto?: boolean;
};

export type ReadTool = {
    name: string;
    description?: string;
    recommended: boolean;
};

export type BusinessLogicSettingsValue = {
    taskSource?: string;
    taskSourceTool?: string;
    taskIdPattern?: string;
    criteriaLocation?: "auto" | "heading" | "field";
    criteriaHeading?: string;
    criteriaField?: string;
    teamGuidance?: string;
    commentWhenMet?: boolean;
    recheckOn?: "failing" | "push" | "request";
    requireTask?: boolean;
};

export type TryReadResult = {
    status:
        | "found"
        | "no_reference"
        | "no_tracker"
        | "not_found"
        | "unavailable"
        | "cant_read";
    task?: {
        id: string;
        title?: string;
        tracker: string;
        url?: string;
        descriptionLength: number;
        acceptanceCriteria: number;
        criteriaFromSettings: boolean;
        /** The heading or field named in the settings isn't on this task. */
        criteriaNotWhereSaid?: boolean;
        canJudge: boolean;
        hasAttachments: boolean;
        parent?: { id: string; title?: string };
        subtasks?: number;
    };
    message?: string;
};

export type RequirementTopic =
    | "empty_and_error_states"
    | "permissions"
    | "default_values"
    | "validation"
    | "audit_and_logging"
    | "data_and_persistence"
    | "notifications"
    | "ui_and_copy"
    | "integrations"
    | "performance"
    | "other";

/** Mirrors `IntentCockpit` in libs/agents/business-validation/runs/insights.ts. */
export type IntentCockpit = {
    /** PRs checked against a task. */
    pullRequests: number;
    /** Of those, how many met it. */
    met: number;
    metRate?: number;
    previousMetRate?: number;
    notInTaskRate?: number;
    withoutTaskRate?: number;
    byAuthor: Array<{ author: string; pullRequests: number; metRate: number }>;
    unidentifiedRate?: number;
    mostMissed: Array<{ topic: RequirementTopic; pullRequests: number }>;
    /** PRs Business Logic ran on in the range, checked or not. */
    ranOn: number;
    notChecked: Record<NotCheckedReason, number>;
    /** The same PRs per reason, by the run's own reason (`judge_timeout`, `task_not_found`, …). */
    notCheckedByReason: Record<NotCheckedReason, Record<string, number>>;
    gaps: { flagged: number; fixed: number; open: number; waived: number };
    notInTask: { pullRequests: number; accepted: number };
    byTeam: Array<{
        teamId: string;
        pullRequests: number;
        metRate?: number;
        notInTaskRate?: number;
        withoutTaskRate?: number;
    }>;
};

export type RequirementState = "met" | "partial" | "missing" | "check_manually";

/** Mirrors `BusinessLogicTestResult` in trigger-business-validation.use-case.ts. */
export type BusinessLogicTestResult = {
    pullRequest: {
        number: number;
        url: string;
        title?: string;
        repositoryName: string;
    };
    references: Array<{
        raw: string;
        id: string;
        kind: string;
        source: "command" | "title" | "branch" | "body";
        intent: "closes" | "part_of" | "mentions";
        /** A lower-case key in prose (`gpt-5`): a task only where a tracker has that team. */
        loose?: boolean;
    }>;
    attempts: Array<{
        reference: string;
        tracker: string;
        status: "found" | "not_found" | "error";
        message?: string;
        tools?: string[];
    }>;
    trackers: string[];
    tasks: Array<{
        tracker: string;
        id: string;
        title?: string;
        url?: string;
        criteria: string[];
        descriptionLength: number;
    }>;
    verdict: {
        status:
            | "compliant"
            | "issues_found"
            | "skipped"
            | "task_too_thin"
            | "task_missing"
            | "task_required";
        passed: boolean;
        reason?: string;
        message?: string;
        tasks: Array<{
            tracker: string;
            id: string;
            title?: string;
            passed: boolean;
            requirements: Array<{
                requirement: string;
                state: RequirementState;
                note?: string;
                downgraded?: string;
                accepted?: { by: string };
            }>;
            outOfScope: Array<{ change: string; accepted?: { by: string } }>;
        }>;
    };
    comment: {
        posted: boolean;
        reason?: string;
        body?: string;
        editsExisting: boolean;
    };
    /** Posts this result as shown, without running it again. */
    previewToken: string;
};

/** Why a PR was not checked against a task, as a lead acts on it. */
export type NotCheckedReason =
    "no_task" | "couldnt_read" | "too_thin" | "couldnt_judge";

/** A Cockpit number whose pull requests can be listed. */
export type IntentBucket =
    | "met"
    | "not_met"
    | "not_in_task"
    | "gaps_fixed"
    | "gaps_open"
    | "gaps_waived"
    | NotCheckedReason
    | `topic:${RequirementTopic}`
    | `author:${string}`;

/** Mirrors `IntentPullRequest` in libs/agents/business-validation/runs/intent-pull-requests.ts. */
export type IntentPullRequest = {
    repositoryId?: string;
    repositoryName?: string;
    pullRequestNumber: number;
    pullRequestTitle?: string;
    checkedAt: string;
    tasks: Array<{ tracker: string; id: string; title?: string; url?: string }>;
    details: Array<{ state?: string; text: string }>;
};

/** Mirrors `JudgeTimeout` in libs/agents/business-validation/business-validation.types.ts. */
export type BusinessLogicTimeout = {
    /** The team's own model; absent when Kodus runs the judge. */
    model?: string;
    seconds: number;
    /** The repository or directory sets its own model, which wins over Routing. */
    overridden?: boolean;
};

/** Mirrors `PullRequestBusinessLogic` in libs/agents/business-validation/runs/pull-request-view.ts. */
export type PullRequestBusinessLogic = {
    /** `open`: the check passes with something left that isn't to fix. */
    status: "met" | "open" | "gaps" | "not_checked";
    checkedAt: string;
    headSha?: string;
    checks: number;
    notChecked?: NotCheckedReason;
    /** The exact reason, for advice that fits it; older APIs leave it out. */
    notCheckedReason?: string;
    /** For a judge that ran out of time: the model and the limit. */
    timeout?: BusinessLogicTimeout;
    /** Tasks the model failed or ran out of time on, beside the checked ones. */
    notJudged?: Array<{
        tracker: string;
        id: string;
        title?: string;
        url?: string;
        timeout?: BusinessLogicTimeout;
    }>;
    /** Tasks too thin to check beside the checked ones, with what Kody didn't read. */
    thinTasks?: Array<{
        tracker: string;
        id: string;
        title?: string;
        url?: string;
        unreadDocuments?: string[];
    }>;
    /** A re-check after this result that was skipped; the result still stands. */
    skippedSince?: {
        checkedAt: string;
        notChecked?: NotCheckedReason;
        notCheckedReason?: string;
        timeout?: BusinessLogicTimeout;
    };
    tasks: Array<{
        tracker: string;
        id: string;
        title?: string;
        url?: string;
        /** Documents of the task not read in full, by name and why. */
        unreadDocuments?: string[];
        /** The PR says it is part of the task: what's missing isn't to fix here. */
        partOf?: boolean;
        requirements: Array<{
            requirement: string;
            source?: string;
            state: RequirementState;
            note?: string;
            where?: string;
            acceptedBy?: string;
        }>;
        outOfScope: Array<{
            change: string;
            where?: string;
            acceptedBy?: string;
        }>;
    }>;
    previous?: { met: number; total: number };
};
