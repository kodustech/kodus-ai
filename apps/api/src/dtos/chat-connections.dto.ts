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

export class StartDiscordAccountDto extends ChatTeamDto {
    @IsOptional()
    @Matches(/^\d{5,25}$/)
    @ApiPropertyOptional({
        description: 'The Discord server the person came from',
        example: '1283844633901797502',
    })
    public serverId?: string;
}

export class FinishDiscordDto {
    @Matches(/^[\w-]{32}$/)
    @ApiProperty({ description: 'The `state` Discord sent back' })
    public state: string;

    @IsString()
    @MaxLength(200)
    @ApiProperty({ description: 'The `code` Discord sent back' })
    public code: string;
}

class NamedDto {
    @ApiProperty({ example: 'Acme Engineering' })
    public name: string;
}

class DiscordServerDto extends NamedDto {
    @ApiProperty({ example: '1283844633901797502' })
    public id: string;
}

export class DiscordConnectionResponseDto {
    @ApiProperty({ description: 'Whether this install has a Discord bot' })
    public available: boolean;

    @ApiProperty({ example: 'https://app.kodus.io/chat/discord' })
    public redirectUri: string;

    @ApiProperty({ type: DiscordServerDto, nullable: true })
    public server: DiscordServerDto | null;

    @ApiProperty({ type: NamedDto, nullable: true })
    public account: NamedDto | null;
}

export class StartDiscordResponseDto {
    @ApiProperty({ description: 'The page of Discord to open' })
    public url: string;
}

export class FinishDiscordResponseDto {
    @ApiProperty({ enum: ['workspace', 'account'] })
    public connected: 'workspace' | 'account';

    @ApiProperty({ example: 'Ana' })
    public accountName: string;

    @ApiPropertyOptional({ example: 'Acme Engineering' })
    public serverName?: string;
}
