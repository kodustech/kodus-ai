import { HTTP_CODE_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RuntimeEnvironmentsController } from '../runtime-environments.controller';
import { ValidationPipe } from '@nestjs/common';
import { ToggleSuiteSpecDto } from '../runtime.dto';
it('accepts asynchronous quarantine commands and refuses an actor in the body', async () => {
    const route = RuntimeEnvironmentsController.prototype.toggleSuiteQuarantine;
    expect(Reflect.getMetadata(PATH_METADATA, route)).toBe(
        ':id/suite/specs/quarantine',
    );
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, route)).toBe(202);
    const pipe = new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
    });
    const body = {
        requestId: 'b121c8e7-ead2-40f4-a8e1-b949e89866a0',
        state: 'active',
        repositoryId: 'repo',
        spec: 'checkout',
        expectedVersion: 1,
        reason: 'verified',
    };
    await expect(
        pipe.transform(body, { type: 'body', metatype: ToggleSuiteSpecDto }),
    ).resolves.toBeDefined();
    await expect(
        pipe.transform(
            { ...body, actor: 'spoof' },
            { type: 'body', metatype: ToggleSuiteSpecDto },
        ),
    ).rejects.toMatchObject({ status: 400 });
});
