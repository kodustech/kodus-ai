import { handlers } from "src/core/config/auth";
import { keepReturnPathOnError } from "src/core/config/auth-error-redirect";

export const GET = keepReturnPathOnError(handlers.GET);
export const POST = keepReturnPathOnError(handlers.POST);
