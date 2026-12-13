import { pathToApiUrl } from "src/core/utils/helpers";

export const ORGANIZATION_PARAMETERS_PATHS = {
    CREATE_OR_UPDATE: pathToApiUrl("/organization-parameters/create-or-update"),
    GET_BY_KEY: pathToApiUrl("/organization-parameters/find-by-key"),
    FIXED_EGRESS_IP: pathToApiUrl("/organization-parameters/fixed-egress-ip"),
    GET_PROVIDERS_LIST: pathToApiUrl("/organization-parameters/list-providers"),
    GET_PROVIDER_MODELS_LIST: pathToApiUrl(
        "/organization-parameters/list-models",
    ),
    GET_MODEL_CAPABILITIES: pathToApiUrl(
        "/organization-parameters/model-capabilities",
    ),
    DELETE_BYOK: pathToApiUrl("/organization-parameters/delete-byok-config"),
    TEST_BYOK: pathToApiUrl("/organization-parameters/test-byok"),
    TEST_BYOK_MODEL: pathToApiUrl("/organization-parameters/test-byok-model"),
    MODEL_OVERRIDES: pathToApiUrl("/organization-parameters/model-overrides"),
    MODEL_OVERRIDES_CLEAR: pathToApiUrl(
        "/organization-parameters/model-overrides/clear",
    ),
    GET_LLM_CONFIG_STATUS: pathToApiUrl(
        "/organization-parameters/llm-config/status",
    ),
    CHATGPT_PLAN_STATUS: pathToApiUrl(
        "/organization-parameters/chatgpt-plan/status",
    ),
    CHATGPT_PLAN_SIGN_IN_START: pathToApiUrl(
        "/organization-parameters/chatgpt-plan/sign-in/start",
    ),
    CHATGPT_PLAN_SIGN_IN_COMPLETE: pathToApiUrl(
        "/organization-parameters/chatgpt-plan/sign-in/complete",
    ),
    CHATGPT_PLAN_SIGN_OUT: pathToApiUrl(
        "/organization-parameters/chatgpt-plan/sign-out",
    ),
    GET_BYOK_PROVIDERS: pathToApiUrl("/organization-parameters/byok/providers"),
    GET_COCKPIT_METRICS_VISIBILITY: pathToApiUrl(
        "/organization-parameters/cockpit-metrics-visibility",
    ),
    UPDATE_COCKPIT_METRICS_VISIBILITY: pathToApiUrl(
        "/organization-parameters/cockpit-metrics-visibility",
    ),
    UPDATE_AUTHOR_FILTERS: pathToApiUrl(
        "/organization-parameters/author-filters",
    ),
    UPDATE_AUTO_LICENSE_ALLOWED_USERS: pathToApiUrl(
        "/organization-parameters/auto-license/allowed-users",
    ),
};
