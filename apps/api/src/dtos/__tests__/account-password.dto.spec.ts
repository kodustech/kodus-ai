import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import { AcceptUserInvitationDto } from '@libs/identity/dtos/accept-user-invitation.dto';
import { SignUpDTO } from '@libs/identity/dtos/create-user-organization.dto';

import {
    ConfirmEmailRequestDto,
    ResetPasswordRequestDto,
} from '../auth-requests.dto';

// Every screen that sets a password, with the field it sends it in.
const SCREENS = [
    ['sign-up', SignUpDTO, 'password'],
    ['invitation', AcceptUserInvitationDto, 'password'],
    ['email confirmation', ConfirmEmailRequestDto, 'password'],
    ['reset', ResetPasswordRequestDto, 'newPassword'],
] as const;

async function passwordAccepted(
    dto: (typeof SCREENS)[number][1],
    field: string,
    password: string,
): Promise<boolean> {
    const errors = await validate(
        plainToInstance(dto as new () => object, { [field]: password }),
    );
    return !errors.some((error) => error.property === field);
}

describe.each(SCREENS)('%s password', (_screen, dto, field) => {
    it.each([
        ['Ação2026', 'an accented letter as the symbol'],
        ['Senhaé12', 'an accented letter as the symbol'],
        ['Ação2026!', 'an accented letter and an ASCII symbol'],
        ['ABCDEF1!', 'no lowercase letter'],
        ['Str0ngP@ssw0rd!', 'the documented example'],
    ])('accepts %s (%s), as the screens do', async (password) => {
        await expect(passwordAccepted(dto, field, password)).resolves.toBe(
            true,
        );
    });

    it.each([
        ['Senha123', 'no symbol'],
        ['Senha12 x', 'only a space between the words'],
        ['senha12!', 'no uppercase letter'],
        ['Senhaaa!', 'no number'],
        ['Sen1!', 'fewer than 8 characters'],
    ])('refuses %s (%s), as the screens do', async (password) => {
        await expect(passwordAccepted(dto, field, password)).resolves.toBe(
            false,
        );
    });
});
