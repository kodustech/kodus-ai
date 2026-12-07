import { CodeReviewPipelineContext } from '@libs/code-review/pipeline/context/code-review-pipeline.context';
import { CheckConclusion, CheckStatus } from './checks-adapter.interface';
import { PipelineObserverContext } from './pipeline-observer.interface';

export const PIPELINE_CHECKS_SERVICE_TOKEN = Symbol(
    'PIPELINE_CHECKS_SERVICE_TOKEN',
);

/** What `finalizeCheck` tried to post, and whether the platform took it. */
export interface CheckFinalization {
    checkRunId: string | number;
    conclusion: CheckConclusion;
    output?: { title: string; summary: string };
    written: boolean;
}

export interface IPipelineChecksService {
    startCheck(
        observerContext: PipelineObserverContext,
        context: CodeReviewPipelineContext,
        stageName: string,
        status?: CheckStatus,
    ): Promise<void>;
    updateCheck(
        observerContext: PipelineObserverContext,
        context: CodeReviewPipelineContext,
        stageName: string,
        status: CheckStatus,
        conclusion?: CheckConclusion,
    ): Promise<void>;
    finalizeCheck(
        observerContext: PipelineObserverContext,
        context: CodeReviewPipelineContext,
        conclusion: CheckConclusion,
        stageName?: string,
        reason?: string,
    ): Promise<CheckFinalization | null>;
}
