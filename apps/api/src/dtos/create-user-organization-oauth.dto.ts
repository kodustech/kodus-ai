import {
    IsEmail,
    IsIn,
    IsObject,
    IsOptional,
    IsString,
    MaxLength,
} from 'class-validator';

import {
    AuthProvider,
    OAUTH_SIGN_IN_PROVIDERS,
} from '@libs/core/domain/enums/auth-provider.enum';
import { IsSimpleEmailFormat } from '@libs/identity/dtos/simple-email-format';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateUserOrganizationOAuthDto {
    @IsString()
    @MaxLength(120)
    @ApiProperty({ example: 'Jane Doe' })
    public name: string;

    @IsString()
    @IsEmail()
    @IsSimpleEmailFormat()
    @MaxLength(320)
    @ApiProperty({ format: 'email', example: 'jane.doe@example.com' })
    public email: string;

    @IsString()
    @MaxLength(8192)
    @ApiProperty({ example: '{{oauthRefreshToken}}' })
    public refreshToken: string;

    @IsIn(OAUTH_SIGN_IN_PROVIDERS)
    @ApiProperty({
        enum: OAUTH_SIGN_IN_PROVIDERS,
        example: AuthProvider.GITHUB,
    })
    public authProvider: AuthProvider;

    @ApiPropertyOptional({
        type: 'object',
        additionalProperties: true,
        description:
            'First-touch attribution from the kodus_first_touch cookie. Stored only when this login creates the organization.',
    })
    @IsOptional()
    @IsObject()
    public firstTouch?: Record<string, unknown>;
}
