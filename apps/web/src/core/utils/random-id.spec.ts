import { randomId } from "./random-id";

const V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("randomId", () => {
    const original = globalThis.crypto.randomUUID;
    afterEach(() => {
        Object.defineProperty(globalThis.crypto, "randomUUID", { value: original, configurable: true, writable: true });
    });

    it("gives a v4 UUID where the page is a secure context", () => {
        expect(randomId()).toMatch(V4);
    });

    // A plain-http origin other than localhost (a dev VM) has no crypto.randomUUID; getRandomValues stays.
    it("gives a distinct v4 UUID where crypto.randomUUID does not exist", () => {
        Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true, writable: true });
        const a = randomId();
        const b = randomId();
        expect(a).toMatch(V4);
        expect(b).toMatch(V4);
        expect(a).not.toBe(b);
    });
});
