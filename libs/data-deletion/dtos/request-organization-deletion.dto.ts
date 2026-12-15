import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength } from 'class-validator';

export class RequestOrganizationDeletionDto {
    @IsString()
    @MaxLength(255)
    @ApiProperty({
        description: "The workspace's name, typed to confirm the deletion.",
        example: 'Example Workspace',
    })
    confirmationName: string;
}
