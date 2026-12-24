import { AuthMode } from '@libs/platform/domain/platformIntegrations/enums/codeManagement/authMode.enum';

export type ForgejoAuthDetail = {
    accessToken: string;
    authMode?: AuthMode;
    host: string;
    /** Filled in when read through `getPlatformAuthDetails`. */
    integrationId?: string;
    /** 2 once every webhook of the integration carries its secret. */
    webhookVersion?: number;
};
