import { ApiProperty } from '@nestjs/swagger';
import { IsUUID, Matches } from 'class-validator';

const TOKEN = /^[\w-]{32}$/;

export class ChatLinkQueryDto {
    @Matches(TOKEN)
    @ApiProperty({ description: 'The token of the link Kody sent in chat' })
    public token: string;
}

export class ApproveChatLinkDto extends ChatLinkQueryDto {
    @IsUUID()
    @ApiProperty({ example: 'c33ef663-70e7-4f43-9605-0bbef979b8e0' })
    public teamId: string;
}

export class ChatLinkResponseDto {
    @ApiProperty({ example: 'discord' })
    public platform: string;

    @ApiProperty({ example: 'Ana' })
    public chatUserName: string;

    @ApiProperty({ example: 'Acme Engineering' })
    public workspaceName: string;

    @ApiProperty({
        description: 'Approving also connects the chat workspace to Kodus',
    })
    public connectsWorkspace: boolean;
}

export class ChatLinkCodeResponseDto {
    @ApiProperty({ example: 'KODY-7F3KQ2MX' })
    public code: string;
}
