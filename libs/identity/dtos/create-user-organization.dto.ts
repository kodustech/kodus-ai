import {
    IsEmail,
    IsNotEmpty,
    IsObject,
    IsOptional,
    IsString,
    Matches,
    MaxLength,
} from 'class-validator';
import { IsAccountPassword } from './account-password';
import { IsSimpleEmailFormat } from './simple-email-format';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class SignUpDTO {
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

    @ApiProperty({ format: 'email', example: 'jane.doe@example.com' })
    @IsString()
    @IsEmail()
    @IsSimpleEmailFormat()
    @MaxLength(320)
    public email: string;

    @ApiProperty({
        format: 'password',
        example: 'Str0ngP@ssw0rd!',
    })
    @IsString()
    @IsAccountPassword()
    @MaxLength(128)
    public password: string;

    @ApiPropertyOptional({
        type: 'object',
        additionalProperties: true,
        description:
            'First-touch attribution from the kodus_first_touch cookie. Stored only when this signup creates the organization. Unknown keys are dropped and values cleaned server-side; a malformed value is discarded, never rejected.',
    })
    @IsOptional()
    @IsObject()
    public firstTouch?: Record<string, unknown>;
}
