import { PlatformType } from '@libs/core/domain/enums';
import { ChecksAdapterFactory } from './checks-adapter.factory';

describe('ChecksAdapterFactory', () => {
    const github = { adapter: 'github' } as any;
    const forgejo = { adapter: 'forgejo' } as any;
    const nullAdapter = { adapter: 'null' } as any;
    const factory = new ChecksAdapterFactory(github, forgejo, nullAdapter);

    it('publishes checks on GitHub and Forgejo only', () => {
        expect(factory.supportsPlatform(PlatformType.GITHUB)).toBe(true);
        expect(factory.supportsPlatform(PlatformType.FORGEJO)).toBe(true);
        expect(factory.getAdapter(PlatformType.GITHUB)).toBe(github);
        expect(factory.getAdapter(PlatformType.FORGEJO)).toBe(forgejo);

        for (const platform of [
            PlatformType.AZURE_REPOS,
            PlatformType.GITLAB,
            PlatformType.BITBUCKET,
        ]) {
            expect(factory.supportsPlatform(platform)).toBe(false);
            expect(factory.getAdapter(platform)).toBe(nullAdapter);
        }
    });

    it('answers supportsPlatform the same way getAdapter picks the null adapter', () => {
        for (const platform of Object.values(PlatformType) as PlatformType[]) {
            expect(factory.supportsPlatform(platform)).toBe(
                factory.getAdapter(platform) !== nullAdapter,
            );
        }
    });
});
