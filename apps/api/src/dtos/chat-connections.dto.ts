import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
    IsOptional,
    IsString,
    IsUUID,
    Matches,
    MaxLength,
} from 'class-validator';

export class ChatTeamDto {
    @IsUUID()
    @ApiProperty({ example: 'c33ef663-70e7-4f43-9605-0bbef979b8e0' })
    public teamId: string;
}

export class StartChatAccountDto extends ChatTeamDto {
    @IsOptional()
    @Matches(/^[A-Z0-9]{5,25}$/)
    @ApiPropertyOptional({
        description: 'The Slack workspace or Discord server they came from',
        example: '1283844633901797502',
    })
    public workspaceId?: string;
}

export class FinishChatDto {
    @Matches(/^[\w-]{32}$/)
    @ApiProperty({ description: 'The `state` the platform sent back' })
    public state: string;

    @IsString()
    @MaxLength(500)
    @ApiProperty({ description: 'The `code` the platform sent back' })
    public code: string;
}

class ChatWorkspaceDto {
    @ApiProperty({ example: '1283844633901797502' })
    public id: string;

    @ApiProperty({ example: 'Acme Engineering' })
    public name: string;
}

class ChatAccountDto {
    @ApiProperty({ example: 'Ana' })
    public name: string;

    @ApiProperty({
        description: 'Known by the email, without having connected it',
    })
    public matchedByEmail: boolean;
}

export class ChatConnectionResponseDto {
    @ApiProperty({
        description: 'Whether this install has the platform set up',
    })
    public available: boolean;

    @ApiProperty({ description: 'Where to create its application' })
    public setUpUrl: string;

    @ApiProperty({ example: 'https://app.kodus.io/chat/discord' })
    public redirectUri: string;

    @ApiProperty({ type: ChatWorkspaceDto, nullable: true })
    public workspace: ChatWorkspaceDto | null;

    @ApiProperty({ type: ChatAccountDto, nullable: true })
    public account: ChatAccountDto | null;

    @ApiProperty({
        description: 'Whether members can connect their account by signing in',
    })
    public signIn: boolean;
}

export class StartChatResponseDto {
    @ApiProperty({
        type: String,
        nullable: true,
        description: 'The page to open. Null: nothing left to do',
    })
    public url: string | null;
}

export class FinishChatResponseDto {
    @ApiProperty({ enum: ['workspace', 'account'] })
    public connected: 'workspace' | 'account';

    @ApiProperty({ example: 'Ana' })
    public accountName: string;

    @ApiPropertyOptional({ example: 'Acme Engineering' })
    public workspaceName?: string;
}
