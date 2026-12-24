// Test doubles (libs/runtime/AGENTS.md): specs and dev wiring import them, production code never does.
import type { Lesson } from '@libs/runtime/blockers/lessons';
import type { EnvironmentSetupProgress, EnvironmentSetupRecord } from '@libs/runtime/run';

import type { EnvironmentSetupStore, SetupSaveOptions } from './environment-setup.store';
import type { LessonStore } from './lesson.store';

export class InMemoryEnvironmentSetupStore implements EnvironmentSetupStore {
    readonly saved: EnvironmentSetupRecord[] = [];
    private readonly byId = new Map<string, EnvironmentSetupRecord>();

    async get(environmentId: string) {
        return this.byId.get(environmentId) ?? null;
    }

    /** Every save asked is in `saved`; the row keeps Postgres's rules (pg-environment-setup.store.ts save). */
    async save(record: EnvironmentSetupRecord, opts: SetupSaveOptions = {}) {
        const copy = JSON.parse(JSON.stringify(record)) as EnvironmentSetupRecord;
        this.saved.push(copy);
        const row = this.byId.get(record.environmentId);
        // A setup requested before the one the row holds is dropped, unless that one gave way to it.
        const gaveWay = row?.yieldedTo?.includes(copy.key) ?? false;
        if (!gaveWay && row?.requestedAt && copy.requestedAt && Date.parse(copy.requestedAt) < Date.parse(row.requestedAt)) return;
        if (row && opts.yieldTo?.includes(row.key)) {
            if (copy.state !== 'setting_up') row.yieldedRequestedAt = copy.requestedAt;
            return;
        }
        if (opts.yieldTo?.length) copy.yieldedTo = [...opts.yieldTo];
        if (row && gaveWay) copy.yieldedRequestedAt = row.yieldedRequestedAt ?? row.requestedAt;
        if (row?.key === copy.key && row.yieldedRequestedAt) copy.yieldedRequestedAt = row.yieldedRequestedAt;
        this.byId.set(record.environmentId, copy);
    }

    async running(limit: number) {
        return [...this.byId.values()]
            .filter((r) => r.state === 'setting_up')
            .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
            .slice(0, limit)
            .map((r) => JSON.parse(JSON.stringify(r)) as EnvironmentSetupRecord);
    }

    async endRunning(record: EnvironmentSetupRecord) {
        const r = this.byId.get(record.environmentId);
        if (!r || r.key !== record.key || r.state !== 'setting_up') return false;
        await this.save(record);
        return true;
    }

    async saveProgress(environmentId: string, key: string, progress: EnvironmentSetupProgress) {
        const r = this.byId.get(environmentId);
        if (r && r.key === key && r.state === 'setting_up') r.progress = JSON.parse(JSON.stringify(progress));
    }
}

export class InMemoryLessonStore implements LessonStore {
    readonly byId = new Map<string, Lesson>();

    async listForRepo(organizationId: string, repositoryId: string) {
        return [...this.byId.values()].filter(
            (l) => l.organizationId === organizationId && l.state === 'active' && (l.scope === 'org' || l.repositoryId === repositoryId),
        );
    }

    async record(lesson: Lesson) {
        const prev = this.byId.get(lesson.lessonId);
        if (prev && prev.organizationId === lesson.organizationId) {
            this.byId.set(lesson.lessonId, { ...prev, helped: prev.helped + 1, lastAt: lesson.lastAt });
        } else if (!prev) {
            this.byId.set(lesson.lessonId, { ...lesson });
        }
    }

    async update(input: { lessonId: string; organizationId: string; action: 'promote' | 'retire'; by: string; at: string }) {
        const l = this.byId.get(input.lessonId);
        if (!l || l.organizationId !== input.organizationId) return false;
        this.byId.set(
            l.lessonId,
            input.action === 'promote'
                ? { ...l, scope: 'org', promotedBy: input.by, promotedAt: input.at }
                : { ...l, state: 'retired', retiredBy: input.by, retiredAt: input.at },
        );
        return true;
    }
}
