import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

type Received = { method?: string; url?: string; body: string };

describe("getUserLogs", () => {
    const env = { ...process.env };
    let server: Server;
    let received: Received[];

    beforeEach(async () => {
        received = [];
        server = createServer((req, res) => {
            let body = "";
            req.on("data", (chunk) => (body += chunk));
            req.on("end", () => {
                received.push({ method: req.method, url: req.url, body });
                res.setHeader("Content-Type", "application/json");
                res.end(JSON.stringify({ data: { logs: [], total: 0 } }));
            });
        });
        await new Promise<void>((resolve) =>
            server.listen(0, "127.0.0.1", resolve),
        );
        process.env.WEB_HOSTNAME_API = "127.0.0.1";
        process.env.WEB_PORT_API = String(
            (server.address() as AddressInfo).port,
        );
        jest.resetModules();
    });

    afterEach(async () => {
        process.env = { ...env };
        await new Promise((resolve) => server.close(resolve));
    });

    // The cloud WAF answers 403 to these texts in a query string.
    it.each(["docs/*", "dist/**", "feature/*", "../src"])(
        "sends the search %s in the body, never in the URL",
        async (search) => {
            const { getUserLogs } = await import("./fetch");
            const filters = {
                page: 2,
                limit: 100,
                startDate: "2026-11-12T03:00:00.000Z",
                search,
            };

            await expect(getUserLogs(filters)).resolves.toEqual({
                logs: [],
                total: 0,
            });

            expect(received).toHaveLength(1);
            const [{ method, url, body }] = received;
            expect(url).toBe("/user-log/code-review-settings/search");
            expect(method).toBe("POST");
            expect(JSON.parse(body)).toEqual(filters);
        },
    );
});
