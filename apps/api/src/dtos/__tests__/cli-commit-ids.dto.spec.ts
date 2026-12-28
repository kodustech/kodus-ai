import 'reflect-metadata';

import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';

import {
    CliReviewRequestDto,
    TrialCliReviewRequestDto,
} from '../cli-review.dto';
import { CliSessionCaptureRequestDto } from '../cli-session-capture.dto';

const refusals = (
    dto: new () => object,
    body: Record<string, unknown>,
    property: string,
) =>
    Object.values(
        validateSync(plainToInstance(dto, body)).find(
            (e) => e.property === property,
        )?.constraints ?? {},
    );

describe('commit ids the CLI sends', () => {
    describe.each([
        ['SHA-1', 'a'.repeat(40)],
        ['SHA-256', 'a'.repeat(64)],
        ['abbreviated', 'a1b2c3d'],
    ])('%s', (_format, sha) => {
        it.each([
            ['a review', CliReviewRequestDto],
            ['a trial review', TrialCliReviewRequestDto],
        ])('is taken by %s', (_label, dto) => {
            const body = { diff: 'x', commitSha: sha, mergeBaseSha: sha };
            expect(refusals(dto, body, 'commitSha')).toEqual([]);
            expect(refusals(dto, body, 'mergeBaseSha')).toEqual([]);
        });

        it('is taken by a session capture', () => {
            expect(
                refusals(CliSessionCaptureRequestDto, { sha }, 'sha'),
            ).toEqual([]);
        });
    });

    it('refuses what is longer than any commit id', () => {
        const sha = 'a'.repeat(65);
        const body = { diff: 'x', commitSha: sha, mergeBaseSha: sha };
        expect(refusals(CliReviewRequestDto, body, 'commitSha')).toEqual([
            'Commit SHA too long',
        ]);
        expect(refusals(CliReviewRequestDto, body, 'mergeBaseSha')).toEqual([
            'Merge-base SHA too long',
        ]);
        expect(
            refusals(CliSessionCaptureRequestDto, { sha }, 'sha'),
        ).toHaveLength(1);
    });
});
