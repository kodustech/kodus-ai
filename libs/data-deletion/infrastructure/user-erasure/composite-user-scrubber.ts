import { Inject, Injectable } from '@nestjs/common';

import {
    EXTERNAL_ERASERS_TOKEN,
    IExternalProcessorEraser,
} from '@libs/data-deletion/domain/contracts/external-eraser.contract';
import {
    ErasedUser,
    IUserDataScrubber,
} from '@libs/data-deletion/domain/contracts/user-data-scrubber.contract';

import { MongoUserScrubber } from './mongo-user-scrubber';

/** An erased user's traces in Mongo and in external processors. */
@Injectable()
export class CompositeUserScrubber implements IUserDataScrubber {
    constructor(
        private readonly mongo: MongoUserScrubber,
        @Inject(EXTERNAL_ERASERS_TOKEN)
        private readonly erasers: IExternalProcessorEraser[],
    ) {}

    async scrubUser(user: ErasedUser): Promise<void> {
        const settled = await Promise.allSettled([
            this.mongo.scrubUser(user),
            ...this.erasers.map((eraser) =>
                eraser.eraseUser({ uuid: user.userId, email: user.email }),
            ),
        ]);
        const failed = settled.find(
            (r): r is PromiseRejectedResult => r.status === 'rejected',
        );
        if (failed) throw failed.reason;
    }
}
