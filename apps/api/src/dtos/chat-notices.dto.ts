import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
    ArrayNotEmpty,
    ArrayUnique,
    IsIn,
    IsOptional,
    IsString,
    Length,
} from 'class-validator';

import { CHAT_EVENTS } from '@libs/notifications/domain/catalog/defaults';
import type { NotificationEvent } from '@libs/notifications/domain/catalog/events';
import {
    CHAT_DESTINATIONS,
    type ChatDestination,
} from '@libs/notifications/domain/contracts/chat-notices.contract';

import { ChatTeamDto } from './chat-connections.dto';

export class ChatPlaceDto {
    @ApiProperty({ example: 'C0123456789' })
    public id: string;

    @ApiProperty({ example: 'dev' })
    public name: string;
}

export class SetNoticeChannelDto extends ChatTeamDto {
    @IsString()
    @Length(1, 100)
    @ApiProperty({
        description: 'The name of the channel, or its id',
        example: 'dev',
    })
    public channel: string;
}

export class SetNoticeEventsDto extends ChatTeamDto {
    @ArrayNotEmpty()
    @ArrayUnique()
    @IsIn(CHAT_EVENTS, { each: true })
    @ApiProperty({
        enum: CHAT_EVENTS,
        isArray: true,
        example: ['kody_rules.auto_paused'],
    })
    public events: NotificationEvent[];

    @IsIn(CHAT_DESTINATIONS)
    @ApiProperty({
        enum: CHAT_DESTINATIONS,
        description:
            'A channel, a direct message to the people it is for, or nowhere in the chat',
    })
    public to: ChatDestination;

    @IsOptional()
    @IsString()
    @Length(1, 100)
    @ApiPropertyOptional({
        description:
            'The name or id of the channel, when it is not the one all notices go to. Only with `to: channel`',
        example: 'dev',
    })
    public channel?: string;
}

class ChatNoticeEventDto {
    @ApiProperty({ enum: CHAT_EVENTS })
    public event: string;

    @ApiProperty({ example: 'Code Review Failed' })
    public label: string;

    @ApiProperty({ example: 'Code Review' })
    public category: string;

    @ApiProperty({ enum: CHAT_DESTINATIONS })
    public to: ChatDestination;

    @ApiPropertyOptional({
        type: ChatPlaceDto,
        description: 'Only when it goes to another channel than the others',
    })
    public channel?: ChatPlaceDto;
}

export class ChatNoticeSettingsDto {
    @ApiProperty({
        type: ChatPlaceDto,
        nullable: true,
        description:
            'Where notices go. Null: nobody chose one, so none is sent',
    })
    public channel: ChatPlaceDto | null;

    @ApiProperty({ type: [ChatNoticeEventDto] })
    public events: ChatNoticeEventDto[];
}
