import { readdirSync, readFileSync } from 'fs';
import { join, relative } from 'path';

import { SOURCE_LINK_HOST, sourceLinkCommit } from '@libs/runtime/protocol/messages';

import { CommitShaSchema, isCommitSha, isSha256Commit } from './commit-sha';

const SHA1 = '0123456789abcdef0123456789abcdef01234567';
const SHA256 = '0123456789abcdef'.repeat(4);

describe('a full commit id', () => {
    it('is 40 or 64 lowercase hex characters', () => {
        for (const id of [SHA1, SHA256]) {
            expect(isCommitSha(id)).toBe(true);
            expect(CommitShaSchema.parse(id)).toBe(id);
        }
        for (const id of ['', 'HEAD', SHA1.slice(1), `${SHA1}0`, SHA256.slice(1), `${SHA256}0`, SHA1.toUpperCase(), `${SHA1}\n`]) {
            expect(isCommitSha(id)).toBe(false);
            expect(CommitShaSchema.safeParse(id).success).toBe(false);
        }
        expect([SHA1, SHA256].map(isSha256Commit)).toEqual([false, true]);
    });

    it('is read whole from a link source URL, never its first 40 characters', () => {
        const url = (sha: string) => `https://${SOURCE_LINK_HOST}/acme/shop/legacy.tar.gz/${sha}?token=SIGNED`;
        expect(sourceLinkCommit(url(SHA1))).toBe(SHA1);
        expect(sourceLinkCommit(url(SHA256))).toBe(SHA256);
        expect(sourceLinkCommit(url(SHA256.slice(0, 52)))).toBeUndefined();
    });
});

describe('the Runtime', () => {
    it('writes no rule of its own for a commit: a 40-character one refuses every SHA-256 repository', () => {
        const root = join(__dirname, '../../..');
        const own: string[] = [];
        const walk = (dir: string) => {
            for (const e of readdirSync(dir, { withFileTypes: true })) {
                const path = join(dir, e.name);
                if (e.isDirectory()) {
                    if (!['node_modules', 'dist', '__tests__', 'fixtures'].includes(e.name)) walk(path);
                } else if (/\.ts$/.test(e.name) && !/\.spec\.ts$/.test(e.name) && /\[(0-9a-f|a-f0-9)\]\{40\}/.test(readFileSync(path, 'utf8'))) {
                    own.push(relative(root, path));
                }
            }
        };
        for (const dir of ['libs/runtime', 'libs/runtime-publish', 'apps/runtime/src', 'apps/api/src/controllers/runtime']) walk(join(root, dir));
        expect(own).toEqual(['libs/runtime/contracts/commit-sha.ts']);
    });
});
