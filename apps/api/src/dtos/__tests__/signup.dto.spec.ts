import { BadRequestException, ValidationPipe } from '@nestjs/common';

import { SignUpDTO } from '@libs/identity/dtos/create-user-organization.dto';

// Same options as the global pipe in apps/api/src/main.ts.
const pipe = new ValidationPipe({
    transform: true,
    whitelist: true,
    forbidNonWhitelisted: true,
    transformOptions: { enableImplicitConversion: true },
});

const run = (body: unknown) =>
    pipe.transform(body, { type: 'body', metatype: SignUpDTO });

describe('SignUpDTO', () => {
    const signUp = {
        name: 'Jane',
        email: 'jane@example.com',
        password: 'Str0ngP@ssw0rd!',
    };

    it('accepts a plain signup', async () => {
        await expect(run(signUp)).resolves.toMatchObject(signUp);
    });

    it.each(['jane.doe+tag@sub.corp.co.uk', 'user_name-1@acme-labs.io'])(
        'accepts standard email %j',
        async (email) => {
            await expect(run({ ...signUp, email })).resolves.toMatchObject({
                ...signUp,
                email,
            });
        },
    );

    it.each([
        '"jane"@example.com',
        'jane@a@example.com',
        'jane doe@example.com',
    ])('rejects malformed email %j', async (email) => {
        await expect(run({ ...signUp, email })).rejects.toBeInstanceOf(
            BadRequestException,
        );
    });

    it('rejects an organizationId: signup never joins an existing organization', async () => {
        await expect(
            run({ ...signUp, organizationId: 'org-1' }),
        ).rejects.toBeInstanceOf(BadRequestException);
    });
});
