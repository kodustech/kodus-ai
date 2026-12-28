import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, Length } from 'class-validator';

import { CHAT_PLATFORMS } from '@libs/chat-channels/chat-channels.types';
import type { KnownBy } from '@libs/chat-channels/people/people.service';
import type { AccountSource } from '@libs/chat-channels/persistence/chat-channels.models';

import { ChatTeamDto } from './chat-connections.dto';

export const ACCOUNT_SOURCES: AccountSource[] = ['git', ...CHAT_PLATFORMS];

export class SearchAccountsDto extends ChatTeamDto {
    @IsIn(ACCOUNT_SOURCES)
    @ApiProperty({ enum: ACCOUNT_SOURCES })
    public source: AccountSource;

    @IsOptional()
    @IsString()
    @Length(0, 100)
    @ApiPropertyOptional({ description: 'Part of the name', example: 'ana' })
    public name?: string;
}

export class ChooseAccountDto extends ChatTeamDto {
    @IsString()
    @Length(1, 200)
    @ApiProperty({
        description: 'The id of the account, as the list of accounts says it',
        example: '583231',
    })
    public accountId: string;
}

export class AccountDto {
    @ApiProperty({ example: '583231' })
    public id: string;

    @ApiProperty({ example: 'ana-dev' })
    public name: string;
}

class PersonAccountDto {
    @ApiProperty({ enum: ACCOUNT_SOURCES })
    public source: AccountSource;

    @ApiProperty({ type: AccountDto, nullable: true })
    public account: AccountDto | null;

    @ApiPropertyOptional({
        enum: ['connected', 'email', 'chosen'],
        description:
            'They connected it, both have the same email, or an owner chose it',
    })
    public knownBy?: KnownBy;

    @ApiPropertyOptional({
        type: AccountDto,
        description: 'Who it may be, by the name. Not used until confirmed',
    })
    public suggestion?: AccountDto;
}

class PersonDto {
    @ApiProperty()
    public userId: string;

    @ApiProperty({ example: 'Ana Souza' })
    public name: string;

    @ApiProperty({ example: 'ana@acme.com' })
    public email: string;

    @ApiProperty({ type: [PersonAccountDto] })
    public accounts: PersonAccountDto[];
}

class PeopleSourceDto {
    @ApiProperty({ enum: ACCOUNT_SOURCES })
    public source: AccountSource;

    @ApiProperty({ description: 'Its people could not be read now' })
    public unavailable: boolean;
}

export class PeopleDto {
    @ApiProperty({ type: [PeopleSourceDto] })
    public sources: PeopleSourceDto[];

    @ApiProperty({ type: [PersonDto] })
    public people: PersonDto[];
}
