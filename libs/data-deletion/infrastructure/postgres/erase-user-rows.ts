import { EntityManager } from 'typeorm';

import { DELETED_USER_LABEL } from '@libs/data-deletion/domain/deleted-user-label';
import { escapeRegex } from '@libs/data-deletion/domain/escape-regex';

/**
 * Deletes one user and every Postgres row that belongs only to them, inside
 * the caller's transaction. Rows that reference the user through a foreign
 * key with ON DELETE CASCADE (user_notifications, cli_devices,
 * user_connection_access) or SET NULL (notification_deliveries,
 * team_cli_key) are handled by the database; `cli_auth_sessions` has no
 * foreign key and holds tokens, so it is deleted here.
 */
export async function eraseUserRows(
    manager: EntityManager,
    user: { userId: string; email: string; organizationId: string },
): Promise<void> {
    const { userId, email, organizationId } = user;
    await manager.query(
        `UPDATE notification_deliveries SET "recipientEmail" = NULL WHERE recipient_user_id = $1`,
        [userId],
    );
    // Notifications other members keep ("x@y was removed") stay, without
    // the email.
    await manager.query(
        `UPDATE notification_deliveries
            SET title = regexp_replace(title, $2, $3, 'gi'),
                body = regexp_replace(body, $2, $3, 'gi')
          WHERE organization_id = $1
            AND (title ~* $2 OR body ~* $2)`,
        [organizationId, escapeRegex(email), DELETED_USER_LABEL],
    );
    await manager.query(`DELETE FROM cli_auth_sessions WHERE user_id = $1`, [
        userId,
    ]);
    await manager.query(
        `DELETE FROM profile_configs WHERE profile_id IN (SELECT uuid FROM profiles WHERE user_id = $1)`,
        [userId],
    );
    await manager.query(`DELETE FROM permissions WHERE user_id = $1`, [userId]);
    await manager.query(`DELETE FROM profiles WHERE user_id = $1`, [userId]);
    await manager.query(`DELETE FROM auth WHERE "userUuid" = $1`, [userId]);
    await manager.query(`DELETE FROM team_member WHERE user_id = $1`, [userId]);
    await manager.query(`DELETE FROM users WHERE uuid = $1`, [userId]);
}
