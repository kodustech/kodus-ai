import { ApiProperty } from '@nestjs/swagger';

import { IsOrganizationName } from '@libs/organization/dtos/organization-name';

export class UpdateOrganizationNameDto {
    @IsOrganizationName()
    @ApiProperty({ example: 'Kodus' })
    public name: string;
}
