import { ApiProperty } from '@nestjs/swagger';
import { IsInt, IsNotEmpty, IsString, IsUUID, Min } from 'class-validator';

export class StartPullRequestReviewDto {
    @IsUUID()
    @ApiProperty({ example: 'c33ef663-70e7-4f43-9605-0bbef979b8e0' })
    public teamId: string;

    @IsString()
    @IsNotEmpty()
    @ApiProperty({
        description: 'Id of a repository selected in the workspace',
        example: '1135722979',
    })
    public repositoryId: string;

    @IsInt()
    @Min(1)
    @ApiProperty({ example: 42 })
    public prNumber: number;
}
