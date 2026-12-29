import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { auth } from "src/core/config/auth";

import { getSetupCookieName } from "./_config/setup-progress-cookie";
import { getStepByPath, SETUP_STEPS } from "./_config/setup-steps";

// Server component: the saved step lives in a cookie, and reading it with the
// client cookie helper during server rendering always came back empty, so
// every visit to /setup was sent to the first step.
export default async function Setup() {
    const session = await auth();
    const userId = session?.user?.userId;

    if (userId) {
        const lastStep = (await cookies()).get(
            getSetupCookieName(userId),
        )?.value;

        // Redirect to the known step path, never to the raw cookie value.
        const step = lastStep ? getStepByPath(lastStep) : undefined;

        if (step) {
            redirect(step.path);
        }
    }

    redirect(SETUP_STEPS[0].path);
}
