import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
    ArrayMaxSize,
    ArrayMinSize,
    IsArray,
    IsBoolean,
    IsInt,
    IsOptional,
    IsString,
    Max,
    MaxLength,
    Min,
    ValidateNested,
} from 'class-validator';

import { FIX_PROMPT_MAX_ISSUES } from '@libs/issues/domain/fix-prompt';

import { ApiResponseBaseDto } from './api-response.dto';

/** What a large selection's earlier requests carried; only counted. */
export class IssuesFixPromptHeaderSoFarDto {
    @ApiProperty()
    @IsInt()
    @Min(0)
    @Max(10_000)
    included: number;

    @ApiProperty()
    @IsBoolean()
    anyTest: boolean;

    @ApiProperty({ type: [String] })
    @IsArray()
    @ArrayMaxSize(1_000)
    @IsString({ each: true })
    @MaxLength(500, { each: true })
    repositories: string[];
}

export class IssuesFixPromptRequestDto {
    @ApiProperty({
        type: [String],
        description: `Issue UUIDs to fix, at most ${FIX_PROMPT_MAX_ISSUES}.`,
    })
    @IsArray()
    @ArrayMinSize(1)
    @ArrayMaxSize(FIX_PROMPT_MAX_ISSUES)
    @IsString({ each: true })
    ids: string[];

    @ApiPropertyOptional({
        description: 'Return remediation sections for a larger selection.',
    })
    @IsOptional()
    @IsBoolean()
    remediationSections?: boolean;

    @ApiPropertyOptional({
        type: IssuesFixPromptHeaderSoFarDto,
        description:
            "On a large selection's last request: what the earlier ones carried. The response then holds the header for the whole selection.",
    })
    @IsOptional()
    @ValidateNested()
    @Type(() => IssuesFixPromptHeaderSoFarDto)
    header?: IssuesFixPromptHeaderSoFarDto;
}

class IssuesFixPromptDto {
    @ApiProperty({
        description:
            "A prompt for the developer's own coding agent; empty when no issue could be included.",
    })
    prompt: string;

    @ApiProperty({ type: [String] })
    included: string[];

    @ApiProperty({
        type: [String],
        description:
            'Asked for but left out: unknown, or in a repository the caller cannot read.',
    })
    skipped: string[];

    @ApiPropertyOptional({
        description:
            'The header of a large selection, on the request that asked for it.',
    })
    header?: string;
}

export class IssuesFixPromptResponseDto extends ApiResponseBaseDto {
    @ApiProperty({ type: IssuesFixPromptDto })
    data: IssuesFixPromptDto;
}

class IssuesFixPromptAvailabilityDto {
    @ApiProperty({
        description:
            "Whether the deep scan's private alpha, which the fix prompt is part of, is enabled for the caller's organization.",
    })
    enabled: boolean;
}

export class IssuesFixPromptAvailabilityResponseDto extends ApiResponseBaseDto {
    @ApiProperty({ type: IssuesFixPromptAvailabilityDto })
    data: IssuesFixPromptAvailabilityDto;
}
