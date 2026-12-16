import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
    IsInt,
    IsOptional,
    IsPositive,
    IsString,
    Max,
} from 'class-validator';

export class GetAutoPauseHistoryDto {
    @ApiPropertyOptional({
        description: 'A repository, or `global` (default) for every one',
    })
    @IsOptional()
    @IsString()
    readonly repositoryId?: string;

    @ApiPropertyOptional({ description: 'Narrows a repository to a directory' })
    @IsOptional()
    @IsString()
    readonly directoryId?: string;

    @ApiPropertyOptional({ description: 'nextCursor of the previous page' })
    @IsOptional()
    @IsString()
    readonly cursor?: string;

    @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 20 })
    @IsOptional()
    @Type(() => Number)
    @IsInt()
    @IsPositive()
    @Max(100)
    readonly limit?: number;
}
