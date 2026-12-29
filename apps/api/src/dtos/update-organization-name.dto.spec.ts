import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { UpdateOrganizationNameDto } from './update-organization-name.dto';

const errorsFor = async (name: unknown) => {
    const errors = await validate(
        plainToInstance(UpdateOrganizationNameDto, { name }),
    );
    return errors.flatMap((error) => Object.values(error.constraints ?? {}));
};

describe('UpdateOrganizationNameDto', () => {
    it('accepts a name with digits', async () => {
        expect(await errorsFor('R10')).toEqual([]);
    });

    it.each([
        ['   ', 'The organization name is required.'],
        [undefined, 'The organization name is required.'],
        ['123456', 'The organization name must contain at least one letter.'],
        [
            'a'.repeat(101),
            'The organization name must have at most 100 characters.',
        ],
    ])('rejects %j', async (name, message) => {
        expect(await errorsFor(name)).toEqual([message]);
    });
});
