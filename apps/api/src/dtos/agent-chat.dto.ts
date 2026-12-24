import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
    IsIn,
    IsNotEmpty,
    IsString,
    IsUUID,
    Matches,
    MaxLength,
} from 'class-validator';

export class AgentChatDto {
    @IsString()
    @IsNotEmpty()
    @MaxLength(20_000)
    @ApiProperty({ example: 'Which pull requests are waiting for a review?' })
    public message: string;

    @IsUUID()
    @ApiProperty({ example: 'c33ef663-70e7-4f43-9605-0bbef979b8e0' })
    public teamId: string;

    @Matches(/^[\w.:-]{1,128}$/)
    @ApiProperty({
        description: 'Messages with the same id are one conversation',
        example: 'b7c1f0de',
    })
    public conversationId: string;
}

export class AnswerAgentActionDto {
    @IsIn(['confirm', 'cancel'])
    @ApiProperty({ enum: ['confirm', 'cancel'] })
    public answer: 'confirm' | 'cancel';
}

export class AgentActionFieldDto {
    @ApiProperty({ example: 'prNumber' })
    public name: string;

    @ApiProperty({ description: 'As the call carries it', example: 12 })
    public value: unknown;
}

export class AgentActionDto {
    @ApiProperty()
    public id: string;

    @ApiProperty({ example: 'Create or update a rule' })
    public title: string;

    @ApiProperty({ description: 'The exact call that runs if confirmed' })
    public detail: string;

    @ApiProperty({ type: AgentActionFieldDto, isArray: true })
    public fields: AgentActionFieldDto[];

    @ApiProperty({ type: String, format: 'date-time' })
    public expiresAt: Date;
}

export class AgentChatResponseDto {
    @ApiProperty()
    public reply: string;

    @ApiProperty({
        type: AgentActionDto,
        isArray: true,
        description: 'Changes that run only once this person confirms them',
    })
    public actions: AgentActionDto[];
}

export class AnswerAgentActionResponseDto {
    @ApiProperty()
    public title: string;

    @ApiProperty({ enum: ['done', 'failed', 'cancelled'] })
    public status: 'done' | 'failed' | 'cancelled';

    @ApiPropertyOptional({ description: 'What the API answered' })
    public result?: unknown;
}
