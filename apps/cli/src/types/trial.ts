export interface TrialStatus {
    fingerprint: string;
    reviewsUsed: number;
    reviewsLimit: number;
    filesLimit: number;
    linesLimit: number;
    resetsAt: string;
    isLimited: boolean;
    /**
     * Why isLimited: this device used its reviews (quota), or trial reviews
     * are full for everyone right now (capacity). Older APIs omit it.
     */
    limitReason?: 'quota' | 'capacity';
}
