import { BadRequestException } from '@nestjs/common';
export const ANALYSES = ['code', 'supply', 'infrastructure', 'cloud'] as const;
export type Analysis = (typeof ANALYSES)[number];

type Options = {
    analyses?: Analysis[];
    contextProfile?: string;
    includeLinkedRepositories?: boolean;
};

// Legacy requests always run code review and may also carry an inventory.
export function selected(input: Options): Analysis[] {
    if (input.analyses !== undefined) {
        const a = input.analyses;
        if (
            !Array.isArray(a) ||
            !a.length ||
            new Set(a).size !== a.length ||
            a.some((v) => !ANALYSES.includes(v))
        )
            throw new BadRequestException(
                'Choose one or more distinct analyses.',
            );
        return a;
    }
    return input.contextProfile
        ? [
              'code',
              'supply',
              'infrastructure',
              ...(input.contextProfile === 'repository'
                  ? []
                  : ['cloud' as const]),
          ]
        : ['code'];
}
export function selection(input: Options) {
    const analyses = selected(input);
    const code = analyses.includes('code');
    const inventory =
        analyses.includes('supply') || analyses.includes('infrastructure');
    const cloud = analyses.includes('cloud');
    const environment = input.contextProfile;
    if (cloud && (!environment || environment === 'repository'))
        throw new BadRequestException('Choose a configured cloud environment.');
    if (!cloud && environment && environment !== 'repository')
        throw new BadRequestException(
            'Select Cloud Environment to use a provider.',
        );
    if (!code && !inventory && input.includeLinkedRepositories)
        throw new BadRequestException(
            'Cloud-only scans do not read linked repositories.',
        );
    return {
        code,
        inventory,
        cloud,
        contextProfile: cloud
            ? environment
            : inventory
              ? 'repository'
              : undefined,
    };
}
