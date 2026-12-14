import {
    IsEmail,
    IsNotEmpty,
    IsString,
    IsStrongPassword,
    MaxLength,
} from 'class-validator';
import { ApiProperty } from '@nestjs/swagger';

// Upper bounds for the auth request fields, well above anything a real
// client sends (an address is at most 254 chars; our JWTs are under 1 KB).
export const AUTH_EMAIL_MAX_LENGTH = 320;
export const AUTH_PASSWORD_MAX_LENGTH = 128;
export const AUTH_TOKEN_MAX_LENGTH = 4096;

export class LoginRequestDto {
    // Not @IsEmail: login must keep working for any address already stored.
    @ApiProperty({ format: 'email', example: 'user@example.com' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(AUTH_EMAIL_MAX_LENGTH)
    email: string;

    // Looser than new passwords so no stored password is locked out.
    @ApiProperty({ format: 'password', example: '{{password}}' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(1024)
    password: string;
}

export class LogoutRequestDto {
    @ApiProperty({ example: '{{refreshToken}}' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(AUTH_TOKEN_MAX_LENGTH)
    refreshToken: string;
}

export class RefreshTokenRequestDto {
    @ApiProperty({ example: '{{refreshToken}}' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(AUTH_TOKEN_MAX_LENGTH)
    refreshToken: string;
}

export class ForgotPasswordRequestDto {
    @ApiProperty({ format: 'email', example: 'user@example.com' })
    @IsString()
    @IsEmail()
    @MaxLength(AUTH_EMAIL_MAX_LENGTH)
    email: string;
}

export class ResetPasswordRequestDto {
    @ApiProperty({ example: '{{resetToken}}' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(AUTH_TOKEN_MAX_LENGTH)
    token: string;

    // Same rule the reset screen shows: 8+ chars, an uppercase letter, a
    // number and a symbol, so a reset sets the same kind of password signup does.
    @ApiProperty({ format: 'password', example: '{{newPassword}}' })
    @IsString()
    @IsStrongPassword({
        minLength: 8,
        minLowercase: 0,
        minUppercase: 1,
        minNumbers: 1,
        minSymbols: 1,
    })
    @MaxLength(AUTH_PASSWORD_MAX_LENGTH)
    newPassword: string;
}

export class ConfirmEmailRequestDto {
    @ApiProperty({ example: '{{confirmationToken}}' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(AUTH_TOKEN_MAX_LENGTH)
    token: string;

    // Whoever holds the link sets the account's password: the same rule as
    // sign-up and reset.
    @ApiProperty({ format: 'password', example: '{{password}}' })
    @IsString()
    @IsStrongPassword({
        minLength: 8,
        minLowercase: 0,
        minUppercase: 1,
        minNumbers: 1,
        minSymbols: 1,
    })
    @MaxLength(AUTH_PASSWORD_MAX_LENGTH)
    password: string;
}

export class ResendEmailRequestDto {
    @ApiProperty({ format: 'email', example: 'user@example.com' })
    @IsString()
    @IsEmail()
    @MaxLength(AUTH_EMAIL_MAX_LENGTH)
    email: string;
}

// Query strings of the lookups, as classes so the global validation pipe
// checks them (a repeated key arrives as an array otherwise).
export class EmailQueryDto {
    // Not @IsEmail: the signup form checks while the address is typed.
    @ApiProperty({ format: 'email', example: 'user@example.com' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(AUTH_EMAIL_MAX_LENGTH)
    email: string;
}

export class TokenQueryDto {
    @ApiProperty({ example: '{{invitationToken}}' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(AUTH_TOKEN_MAX_LENGTH)
    token: string;
}

export class DomainQueryDto {
    @ApiProperty({ example: 'example.com' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(253)
    domain: string;
}
