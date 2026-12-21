import {
    BadRequestException,
    InternalServerErrorException,
} from '@nestjs/common';

import { UpdateOrganizationNameUseCase } from './update-organization-name.use-case';

describe('UpdateOrganizationNameUseCase', () => {
    const organizationService = { update: jest.fn() };
    const telemetry = { organizationUpdated: jest.fn() };
    const request = {
        user: { uuid: 'user-1', organization: { uuid: 'org-1' } },
    };

    const useCase = () =>
        new UpdateOrganizationNameUseCase(
            organizationService as any,
            request as any,
            telemetry as any,
        );

    beforeEach(() => {
        jest.clearAllMocks();
        organizationService.update.mockResolvedValue({
            uuid: 'org-1',
            name: 'R10',
            tenantName: 'tenant',
        });
    });

    it("saves the trimmed name on the requester's organization", async () => {
        await expect(useCase().execute({ name: '  R10 ' })).resolves.toEqual({
            name: 'R10',
        });

        expect(organizationService.update).toHaveBeenCalledWith(
            { uuid: 'org-1' },
            { name: 'R10' },
        );
        expect(telemetry.organizationUpdated).toHaveBeenCalledWith({
            organizationId: 'org-1',
            name: 'R10',
            tenantName: 'tenant',
        });
    });

    it.each(['', '   ', '123456', 'a'.repeat(101)])(
        'rejects %j without saving',
        async (name) => {
            await expect(useCase().execute({ name })).rejects.toBeInstanceOf(
                BadRequestException,
            );
            expect(organizationService.update).not.toHaveBeenCalled();
        },
    );

    it('fails, and reports nothing, when the save wrote no organization', async () => {
        organizationService.update.mockResolvedValue(undefined);

        await expect(
            useCase().execute({ name: 'Acme' }),
        ).rejects.toBeInstanceOf(InternalServerErrorException);
        expect(telemetry.organizationUpdated).not.toHaveBeenCalled();
    });

    it('lets a failed save reach the caller', async () => {
        const failure = new Error('db down');
        organizationService.update.mockRejectedValue(failure);

        await expect(useCase().execute({ name: 'Acme' })).rejects.toBe(failure);
    });
});
