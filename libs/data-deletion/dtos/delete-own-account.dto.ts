import { ApiProperty } from '@nestjs/swagger';
import { IsEmail, IsString, MaxLength } from 'class-validator';

export class DeleteOwnAccountDto {
    @IsString()
    @IsEmail()
    @MaxLength(320)
    @ApiProperty({
        description: "The account's email, typed to confirm the deletion.",
        example: 'you@example.com',
    })
    confirmationEmail: string;
}
