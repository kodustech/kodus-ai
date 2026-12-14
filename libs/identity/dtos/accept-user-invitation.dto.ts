import {
    IsNotEmpty,
    IsOptional,
    IsString,
    IsStrongPassword,
    Matches,
    MaxLength,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class AcceptUserInvitationDto {
    @ApiProperty({
        description: 'Invitation token from the invitation link.',
    })
    @IsString()
    @IsNotEmpty()
    @MaxLength(4096)
    public token: string;

    @ApiProperty({ example: 'Jane Doe' })
    @IsString()
    @IsNotEmpty()
    @MaxLength(120)
    // The name lands in emails and in other members' screens: no markup,
    // no control characters. The form is stricter (letters only); scripts
    // and e2e tenants use digits, so the API only refuses what is unsafe.
    @Matches(/^[^<>\p{Cc}]+$/u, {
        message: 'name must not contain <, > or control characters',
    })
    public name: string;

    @ApiProperty({
        format: 'password',
        example: 'Str0ngP@ssw0rd!',
    })
    @IsString()
    @IsStrongPassword({
        minLength: 8,
        minLowercase: 1,
        minUppercase: 1,
        minNumbers: 1,
        minSymbols: 1,
    })
    @MaxLength(128)
    public password: string;

    @ApiPropertyOptional({ example: '+1-555-0100' })
    @IsString()
    @IsOptional()
    @MaxLength(40)
    public phone?: string;
}
