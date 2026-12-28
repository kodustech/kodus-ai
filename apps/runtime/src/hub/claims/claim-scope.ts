import { boundKeyKind } from '@libs/runtime/fleet/image-store';
import type { CellSession } from '../hub-store';

// Check the hub's enrolled binding before reserving and again before sending
// credentials. A warm host must be assigned a run or suite key first.
export function servesOrganization(session: CellSession, organizationId: string): boolean {
    if (session.owner === 'customer' && session.orgId !== organizationId) return false;
    return session.boundKey == null || boundKeyKind(organizationId, session.boundKey) !== null;
}
