import { ConflictException } from '@nestjs/common';

/**
 * Why a deletion was refused. The web reads the code to offer the way out:
 * `SOLE_OWNER` links to members to promote an owner, `LAST_MEMBER` to the
 * workspace deletion.
 */
export type DeletionConflictCode =
    | 'SOLE_OWNER'
    | 'LAST_MEMBER'
    | 'CONFIRMATION_MISMATCH'
    | 'ALREADY_REQUESTED'
    | 'NOT_ALLOWED';

const MESSAGES: Record<DeletionConflictCode, string> = {
    SOLE_OWNER:
        'You are the only active owner. Promote another member to owner first.',
    LAST_MEMBER:
        'You are the last active member. Delete the workspace instead.',
    CONFIRMATION_MISMATCH: 'The confirmation does not match.',
    ALREADY_REQUESTED: 'This workspace is already being deleted.',
    NOT_ALLOWED: 'You are not allowed to delete this workspace.',
};

export function deletionConflict(code: DeletionConflictCode) {
    return new ConflictException({ code, message: MESSAGES[code] });
}
