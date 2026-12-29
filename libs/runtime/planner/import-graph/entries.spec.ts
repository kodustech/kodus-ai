import type { RepoReader } from '../repo-reader';
import { ENTRY_FINDER_LIMITS } from './entry-finder';
import { entriesReaching } from './reach';

const treeOf = (files: Record<string, string>): RepoReader => ({
    list: async (dir) => {
        const prefix = dir ? `${dir}/` : '';
        const out = new Set<string>();
        for (const f of Object.keys(files)) if (f.startsWith(prefix)) out.add(f.slice(prefix.length).includes('/') ? `${f.slice(prefix.length).split('/')[0]}/` : f.slice(prefix.length));
        return [...out].sort();
    },
    read: async (path) => files[path] ?? null,
    paths: async () => Object.keys(files),
});

const BAG_BEFORE = `export function toBagItem(product: { name: string; description?: string }) {
    return { name: product.name, description: product.description ?? '' };
}
export function bagLabel(name: string) {
    return name.toUpperCase();
}
`;
const BAG_AFTER = BAG_BEFORE.replace("product.description ?? ''", 'product.description');

// A shop's functions codebase: two routes behind one app, served by one onRequest export that the codebase index groups.
const SHOP = {
    '.firebaserc': '{ "projects": { "default": "shop-dev" } }',
    'functions/order/src/api/utils/bag.ts': BAG_BEFORE,
    'functions/order/src/api/controllers/orders.ts': [
        "import { toBagItem } from '../utils/bag';",
        'export const createOrder = (req, res) => {',
        '    res.json({ items: req.body.products.map(toBagItem) });',
        '};',
        'export const listOrders = (req, res) => {',
        '    res.json([]);',
        '};',
    ].join('\n'),
    'functions/order/src/api/routes.ts': [
        "import { Router } from 'express';",
        "import { createOrder, listOrders } from './controllers/orders';",
        'const router = Router();',
        "router.get('/orders', listOrders);",
        "router.post('/orders', createOrder);",
        'export default router;',
    ].join('\n'),
    'functions/order/src/api/app.ts': ["import express from 'express';", "import router from './routes';", 'const app = express();', "app.use('/v1', router);", 'export default app;'].join('\n'),
    'functions/order/src/codebases/core.ts': ["import { onRequest } from 'firebase-functions/v2/https';", "import app from '../api/app';", 'export const checkout = onRequest(app);'].join('\n'),
    'functions/order/src/index.ts': "export * as order from './codebases/core';",
};

const lines = (text: string, needle: string) => [text.split('\n').findIndex((l) => l.includes(needle)) + 1];

describe('entries reaching a changed function', () => {
    it('reads a Nest controller prefix bound to a same-file constant, and gives no route for one it cannot read', async () => {
        const target = 'src/things/things.service.ts';
        const service = 'export class ThingsService {\n  record() {\n    return 1;\n  }\n}';
        const controller = (head: string) =>
            `import { ThingsService } from './things.service';\n${head}\nexport class ThingsController {\n  constructor(private readonly things: ThingsService) {}\n  @Post('/changed')\n  changed() { return this.things.record(); }\n}`;
        const files = { [target]: service, 'src/things/things.controller.ts': controller("export const THINGS_PATH = '/things/events';\n@Controller(THINGS_PATH)") };
        const { entries } = await entriesReaching({ base: treeOf(files), head: treeOf(files) }, [target], [target], () => [3]);
        // The handler's references are keyed by the whole route, so the change is followed into it.
        expect((entries[target] ?? []).map((e) => [e.declared, e.calls])).toEqual([['POST /things/events/changed', 'yes']]);
        const imported = { [target]: service, 'src/things/things.controller.ts': controller("import { THINGS_PATH } from './paths';\n@Controller(THINGS_PATH)") };
        const none = await entriesReaching({ base: treeOf(imported), head: treeOf(imported) }, [target], [target], () => [3]);
        expect(none.entries[target] ?? []).toEqual([]);
        const options = { [target]: service, 'src/things/things.controller.ts': controller("@Controller({ path: 'things/events', version: '1' })") };
        const withOptions = await entriesReaching({ base: treeOf(options), head: treeOf(options) }, [target], [target], () => [3]);
        expect((withOptions.entries[target] ?? []).map((e) => [e.declared, e.calls])).toEqual([['POST /things/events/changed', 'yes']]);
    });

    it('ranks the route whose handler calls the changed function first, and serves it at the emulator URL of its export', async () => {
        const target = 'functions/order/src/api/utils/bag.ts';
        const { entries } = await entriesReaching({ base: treeOf(SHOP), head: treeOf({ ...SHOP, [target]: BAG_AFTER }) }, [target], [target], () => lines(BAG_AFTER, 'product.description'));
        expect(entries[target].map((e) => [e.route, e.calls])).toEqual([
            ['POST /v1/orders', 'yes'],
            ['GET /v1/orders', 'no'],
        ]);
        expect(entries[target][0]).toMatchObject({
            declared: 'POST /orders',
            file: 'functions/order/src/api/routes.ts',
            function: { exportName: 'order-checkout', region: 'us-central1' },
            urlPath: '/shop-dev/us-central1/order-checkout/v1/orders',
            chain: [target, 'functions/order/src/api/controllers/orders.ts', 'functions/order/src/api/routes.ts', 'functions/order/src/api/app.ts', 'functions/order/src/codebases/core.ts'],
        });
    });

    describe('a route file with several routers', () => {
        const target = 'functions/order/src/api/utils/bag.ts';
        const routes = 'functions/order/src/api/routes.ts';
        const reached = async (files: Record<string, string>) => {
            const { entries } = await entriesReaching({ base: treeOf(files), head: treeOf({ ...files, [target]: BAG_AFTER }) }, [target], [target], () => lines(BAG_AFTER, 'product.description'));
            return entries[target].map((e) => [e.route, e.calls, e.urlPath]);
        };
        const code = (...body: string[]) => ["import { Router } from 'express';", "import { createOrder, listOrders } from './controllers/orders';", ...body].join('\n');
        const app = (...body: string[]) => ["import express from 'express';", ...body, 'export default app;'].join('\n');

        it('serves a route of a router nested in the same file under both prefixes', async () => {
            const files = {
                ...SHOP,
                [routes]: code('const router = Router();', 'const mineRouter = Router();', "mineRouter.post('/by-paths', createOrder);", "router.use('/mine', signedIn, mineRouter);", "router.get('/orders', listOrders);", 'export default router;'),
            };
            expect(await reached(files)).toEqual([
                ['POST /v1/mine/by-paths', 'yes', '/shop-dev/us-central1/order-checkout/v1/mine/by-paths'],
                ['GET /v1/orders', 'no', '/shop-dev/us-central1/order-checkout/v1/orders'],
            ]);
        });

        it('keeps the prefix of the nested router when no function serves the app', async () => {
            const files = {
                ...SHOP,
                [routes]: code('const router = Router();', 'const mineRouter = Router();', "mineRouter.post('/by-paths', createOrder);", "router.use('/mine', mineRouter);", 'export default router;'),
                'functions/order/src/codebases/core.ts': "import app from '../api/app';\nexport const checkout = app;",
            };
            expect(await reached(files)).toEqual([['POST /mine/by-paths', 'yes', undefined]]);
        });

        it('gives the same path on two routers its own handler and its own mount', async () => {
            const files = {
                ...SHOP,
                [routes]: code('export const ordersRouter = Router();', 'export const storeOrdersRouter = Router();', "ordersRouter.post('/', listOrders);", "storeOrdersRouter.post('/', createOrder);"),
                'functions/order/src/api/app.ts': app("import { ordersRouter, storeOrdersRouter } from './routes';", 'const app = express();', "app.use('/orders', ordersRouter);", "app.use('/stores/:storeId/orders', storeOrdersRouter);"),
            };
            expect((await reached(files)).map(([route, calls]) => [route, calls])).toEqual([
                ['POST /stores/:storeId/orders', 'yes'],
                ['POST /orders', 'no'],
            ]);
        });

        it('keeps the handler of a route declared on no named router beside a named one', async () => {
            const files = {
                ...SHOP,
                [routes]: code('const router = Router();', "router.get('/orders', listOrders);", "Router().get('/orders', createOrder);", 'export default router;'),
            };
            expect((await reached(files)).map(([route, calls]) => [route, calls])).toEqual([
                ['GET /v1/orders', 'yes'],
                ['GET /v1/orders', 'no'],
            ]);
        });

        it('names no prefix for a router the file above does not import, rather than its neighbour\'s', async () => {
            const files = {
                ...SHOP,
                [routes]: code('export const ordersRouter = Router();', 'export const storeOrdersRouter = Router();', "ordersRouter.get('/list', listOrders);", "storeOrdersRouter.post('/new', createOrder);"),
                'functions/order/src/api/app.ts': app("import { ordersRouter } from './routes';", 'const app = express();', "app.use('/orders', ordersRouter);"),
            };
            expect(await reached(files)).toEqual([
                ['POST /new', 'yes', undefined],
                ['GET /orders/list', 'no', '/shop-dev/us-central1/order-checkout/orders/list'],
            ]);
        });

        it('follows a router through a barrel that renames it and a nested router of the app file', async () => {
            const files = {
                ...SHOP,
                [routes]: code('const router = Router();', "router.post('/orders', createOrder);", 'export { router };'),
                'functions/order/src/api/barrel.ts': "export { router as ordersRouter } from './routes';",
                'functions/order/src/api/app.ts': app("import { ordersRouter } from './barrel';", 'const app = express();', 'const v2 = express.Router();', "v2.use('/shop', ordersRouter);", "app.use('/v2', v2);"),
            };
            expect((await reached(files))[0][0]).toBe('POST /v2/shop/orders');
        });
    });

    it('keeps the file-level order when the changed lines sit in no function', async () => {
        const target = 'functions/order/src/api/utils/bag.ts';
        const { entries } = await entriesReaching({ base: treeOf(SHOP) }, [target], [target], () => []);
        expect(entries[target].map((e) => e.calls)).toEqual(['unknown', 'unknown']);
    });

    it('does not rank a route whose handler calls another function of the same file', async () => {
        const target = 'functions/order/src/api/utils/bag.ts';
        const label = BAG_AFTER.replace('name.toUpperCase()', 'name.toLowerCase()');
        const { entries } = await entriesReaching({ base: treeOf(SHOP), head: treeOf({ ...SHOP, [target]: label }) }, [target], [target], () => lines(label, 'toLowerCase'));
        expect(entries[target].map((e) => e.calls)).toEqual(['no', 'no']);
    });

    it('reads the region of the onRequest options and falls back to the project placeholder', async () => {
        const files = {
            ...SHOP,
            '.firebaserc': '{}',
            'functions/order/src/codebases/core.ts': ["import { onRequest } from 'firebase-functions/v2/https';", "import app from '../api/app';", "export const checkout = onRequest({ region: 'southamerica-east1' }, app);"].join('\n'),
        };
        const target = 'functions/order/src/api/utils/bag.ts';
        const { entries } = await entriesReaching({ base: treeOf(files) }, [target], [target], () => []);
        expect(entries[target][0].urlPath).toBe('/<project>/southamerica-east1/order-checkout/v1/orders');
    });

    it('answers a route with no function when no onRequest export serves the app', async () => {
        const files = { ...SHOP, 'functions/order/src/codebases/core.ts': "import app from '../api/app';\nexport const checkout = app;" };
        const target = 'functions/order/src/api/utils/bag.ts';
        const { entries } = await entriesReaching({ base: treeOf(files) }, [target], [target], () => []);
        expect(entries[target][0]).not.toHaveProperty('urlPath');
        expect(entries[target][0].route).toBe('GET /orders');
    });

    it('ends on a cycle of imports', async () => {
        const files = {
            'src/a.ts': "import { b } from './b';\nexport const a = () => b();",
            'src/b.ts': "import { a } from './a';\nexport const b = () => a();",
            'src/routes.ts': "import { Router } from 'express';\nimport { a } from './a';\nconst router = Router();\nrouter.get('/a', a);",
        };
        const { entries } = await entriesReaching({ base: treeOf(files) }, ['src/a.ts'], ['src/a.ts'], () => [2]);
        expect(entries['src/a.ts'].map((e) => [e.route, e.calls])).toEqual([['GET /a', 'yes']]);
    });

    it('answers nothing for a file no route imports', async () => {
        const files = { 'src/a.ts': 'export const a = 1;' };
        expect((await entriesReaching({ base: treeOf(files) }, ['src/a.ts'], ['src/a.ts'])).entries).toEqual({});
    });

    describe('a change inside one function of a shared helper module', () => {
        // The helper module holds several functions. Stock checks import it and call validateOrderStock; order creation reaches
        // generateRegularProductFromStore through utils/order.ts. Stock checks sit one hop nearer than order creation.
        const BODY = (container: string) => [
            `${container} {`,
            '    generateRegularProductFromStore(item) {',
            '        return { id: item.id, price: item.price };',
            '    },',
            '    generateOrderProductsFromStore(items) {',
            '        return items.map((i) => BagUtils.generateRegularProductFromStore(i));',
            '    },',
            '    validateOrderStock(items) {',
            '        return items.every((i) => i.quantity > 0);',
            '    },',
            '}',
        ];
        const bagDefault = (price: string) => ["const BagUtils = {", ...BODY('').slice(1, -1).map((l) => l).map((l) => l.replace('item.price', price)), '};', 'export default BagUtils;'].join('\n');
        const ORDER_UTIL = ["import BagUtils from './bag';", 'export function generateOrderWithCorrectPrices(order) {', '    return { ...order, products: BagUtils.generateOrderProductsFromStore(order.products) };', '}'].join('\n');
        const STOCK_SERVICE = ["import BagUtils from '../utils/bag';", 'export const checkStock = (req, res) => {', '    res.json({ ok: BagUtils.validateOrderStock(req.body.items) });', '};'].join('\n');
        const ORDER_CONTROLLER = ["import { generateOrderWithCorrectPrices } from '../utils/order';", 'export const createOrder = (req, res) => {', '    res.json(generateOrderWithCorrectPrices(req.body));', '};'].join('\n');
        const shop = (bag: string, overrides: Record<string, string> = {}) => ({
            'src/utils/bag.ts': bag,
            'src/utils/order.ts': ORDER_UTIL,
            'src/stock/routes.ts': ["import { Router } from 'express';", "import { checkStock } from './service';", 'const router = Router();', "router.post('/stock-checks', checkStock);", 'export default router;'].join('\n'),
            'src/stock/service.ts': STOCK_SERVICE,
            'src/orders/routes.ts': ["import { Router } from 'express';", "import { createOrder } from './controller';", 'const router = Router();', "router.post('/orders', createOrder);", 'export default router;'].join('\n'),
            'src/orders/controller.ts': ORDER_CONTROLLER,
            ...overrides,
        });
        const target = 'src/utils/bag.ts';
        const run = async (before: string, after: string, overrides: Record<string, string> = {}, line = 'price') => {
            const head = shop(after, overrides);
            return entriesReaching({ base: treeOf(shop(before, overrides)), head: treeOf(head) }, [target], [target], () => lines(after, line));
        };
        const calls = (list: { route: string; calls: string }[]) => list.map((e) => [e.route, e.calls]);

        it('maps to the routes whose chain calls that function, not every route that imports the helper (default-export object)', async () => {
            const { entries, routes } = await run(bagDefault('item.price'), bagDefault('item.price * 2'), {}, 'price * 2');
            expect(calls(entries[target])).toEqual([
                ['POST /orders', 'yes'],
                ['POST /stock-checks', 'no'],
            ]);
            expect(entries[target][0].chain).toEqual([target, 'src/utils/order.ts', 'src/orders/controller.ts', 'src/orders/routes.ts']);
            // The graph's own file-level routes list the symbol-reaching route first too.
            expect(routes[target].map((r) => r.route)).toEqual(['POST /orders', 'POST /stock-checks']);
        });

        it('counts a call through a namespace import (Utils.fn())', async () => {
            const ns = (price: string) => ['export function generateRegularProductFromStore(item) {', `    return { price: ${price} };`, '}', 'export function generateOrderProductsFromStore(items) {', '    return items.map(generateRegularProductFromStore);', '}', 'export function validateOrderStock(items) {', '    return items.length > 0;', '}'].join('\n');
            const overrides = {
                'src/utils/order.ts': ["import * as BagUtils from './bag';", 'export function generateOrderWithCorrectPrices(order) {', '    return BagUtils.generateOrderProductsFromStore(order.products);', '}'].join('\n'),
                'src/stock/service.ts': ["import * as BagUtils from '../utils/bag';", 'export const checkStock = (req, res) => {', '    res.json({ ok: BagUtils.validateOrderStock(req.body.items) });', '};'].join('\n'),
            };
            const { entries } = await run(ns('item.price'), ns('item.price * 2'), overrides, 'price * 2');
            expect(calls(entries[target])).toEqual([
                ['POST /orders', 'yes'],
                ['POST /stock-checks', 'no'],
            ]);
        });

        it('counts a call through a class of static helpers and through its injected instance', async () => {
            const cls = (price: string) => ['export class BagUtils {', '    static generateRegularProductFromStore(item) {', `        return { price: ${price} };`, '    }', '    static generateOrderProductsFromStore(items) {', '        return items.map((i) => BagUtils.generateRegularProductFromStore(i));', '    }', '    static validateOrderStock(items) {', '        return items.length > 0;', '    }', '}'].join('\n');
            const overrides = {
                'src/utils/order.ts': ["import { BagUtils } from './bag';", 'export function generateOrderWithCorrectPrices(order) {', '    return BagUtils.generateOrderProductsFromStore(order.products);', '}'].join('\n'),
                'src/stock/service.ts': ["import { BagUtils } from '../utils/bag';", 'export const checkStock = (req, res) => {', '    res.json({ ok: BagUtils.validateOrderStock(req.body.items) });', '};'].join('\n'),
            };
            const { entries } = await run(cls('item.price'), cls('item.price * 2'), overrides, 'price * 2');
            expect(calls(entries[target])).toEqual([
                ['POST /orders', 'yes'],
                ['POST /stock-checks', 'no'],
            ]);
        });

        it('keeps a route that hands the whole helper object around, since any member can be called through it', async () => {
            const overrides = { 'src/stock/service.ts': ["import BagUtils from '../utils/bag';", 'const run = (utils, items) => utils.validateOrderStock(items);', 'export const checkStock = (req, res) => {', '    res.json({ ok: run(BagUtils, req.body.items) });', '};'].join('\n') };
            const { entries } = await run(bagDefault('item.price'), bagDefault('item.price * 2'), overrides, 'price * 2');
            expect(calls(entries[target])).toEqual([
                ['POST /stock-checks', 'yes'],
                ['POST /orders', 'yes'],
            ]);
        });

        it('keeps every importing route when the change sits at module top level', async () => {
            const top = (init: string) => [`${init}`, bagDefault('item.price')].join('\n');
            const { entries } = await run(top('registerDefaults();'), top('registerDefaults(true);'), {}, 'registerDefaults(true)');
            expect(calls(entries[target])).toEqual([
                ['POST /stock-checks', 'unknown'],
                ['POST /orders', 'unknown'],
            ]);
        });

        it('falls back to the file-level answer when the module is CommonJS', async () => {
            const cjs = (price: string) => [`function generateRegularProductFromStore(item) { return { price: ${price} }; }`, 'function validateOrderStock(items) { return items.length > 0; }', 'module.exports = { generateRegularProductFromStore, validateOrderStock };'].join('\n');
            const { entries } = await run(cjs('item.price'), cjs('item.price * 2'), {}, 'price * 2');
            expect(entries[target].map((e) => e.calls)).not.toContain('no');
            expect(entries[target].length).toBeGreaterThan(0);
        });
    });

    describe('a container re-exported through a barrel', () => {
        const U = (body: string) => ['const Utils = {', '    fn() {', `        return ${body};`, '    },', '    other() {', '        return 2;', '    },', '};', 'export default Utils;'].join('\n');
        const route = (imp: string, call: string, path: string) => [`import ${imp} from './barrel';`, "import express from 'express';", 'const app = express();', `app.get('${path}', (q, s) => s.send(${call}));`, 'export default app;'].join('\n');
        const target = 'src/u.ts';
        const barrels: Record<string, { barrel: string; imp: string; call: (member: string) => string }> = {
            'named re-export': { barrel: "import Utils from './u';\nexport { Utils };", imp: '{ Utils }', call: (m) => `Utils.${m}()` },
            'default re-export': { barrel: "import Utils from './u';\nexport default Utils;", imp: 'Utils', call: (m) => `Utils.${m}()` },
            'aliased re-export': { barrel: "import Utils from './u';\nexport { Utils as U };", imp: '{ U }', call: (m) => `U.${m}()` },
            'namespace re-export': { barrel: "import * as ns from './u';\nexport { ns };", imp: '{ ns }', call: (m) => `ns.${m}()` },
        };
        const run = async (barrel: string, imp: string, call: (m: string) => string) => {
            const files = (body: string) => ({ [target]: U(body), 'src/barrel.ts': barrel, 'src/r.ts': route(imp, call('fn'), '/a'), 'src/r2.ts': route(imp, call('other'), '/b') });
            const head = files('1 + 1');
            const { entries } = await entriesReaching({ base: treeOf(files('1')), head: treeOf(head) }, [target], [target], () => lines(head[target], '1 + 1'));
            return Object.fromEntries(entries[target].map((e) => [e.route, e.calls]));
        };

        for (const [name, { barrel, imp, call }] of Object.entries(barrels)) {
            it(`keeps the route that calls the changed member through a ${name}`, async () => {
                const got = await run(barrel, imp, call);
                expect(got['GET /a']).toBe('yes');
                // A namespace re-export is passed on whole: conservative, so only the other forms narrow.
                if (!name.startsWith('namespace')) expect(got['GET /b']).not.toBe('yes');
            });
        }
        it('narrows the member through a named re-export', async () => {
            const { barrel, imp, call } = barrels['named re-export'];
            expect((await run(barrel, imp, call))['GET /b']).toBe('no');
        });
    });

    describe('a helper with two importers, one that never calls the changed member (every importer path counts)', () => {
        const bag = (price: string) =>
            [
                'const BagUtils = {',
                '    changed(item) {',
                `        return { price: ${price} };`,
                '    },',
                '    other() {',
                '        return 1;',
                '    },',
                '    orderItems(items) {',
                '        return items.map((i) => BagUtils.changed(i));',
                '    },',
                '};',
                'export default BagUtils;',
            ].join('\n');
        const router = (imports: string, lines: string[]) => ["import { Router } from 'express';", imports, 'const router = Router();', ...lines, 'export default router;'].join('\n');
        const getRoutes = Array.from({ length: 12 }, (_, k) => `router.get('/orders/${String(k).padStart(2, '0')}', summarizeOrder);`);
        const shop = (price: string) => ({
            'src/utils/bag.ts': bag(price),
            // sorts first among the importers and only uses another member
            'src/services/order.ts': ["import BagUtils from '../utils/bag';", 'export const summarize = () => BagUtils.other();'].join('\n'),
            'src/utils/order.ts': ["import BagUtils from './bag';", 'export const createItems = (items) => BagUtils.orderItems(items);'].join('\n'),
            'src/controllers/order.ts': [
                "import { summarize } from '../services/order';",
                "import * as OrderUtils from '../utils/order';",
                'export const summarizeOrder = (req, res) => res.json(summarize());',
                'export const createOrder = (req, res) => res.json(OrderUtils.createItems(req.body.items));',
            ].join('\n'),
            'src/routes/order.ts': router("import { summarizeOrder, createOrder } from '../controllers/order';", [...getRoutes, "router.post('/orders', createOrder);"]),
            'src/routes/legacy.ts': router("import { summarize } from '../services/order';", ["router.get('/legacy', (q, s) => s.json(summarize()));"]),
        });
        const target = 'src/utils/bag.ts';
        const run = () => {
            const head = shop('item.price * 2');
            return entriesReaching({ base: treeOf(shop('item.price')), head: treeOf(head) }, [target], [target], () => lines(head[target], 'price * 2'));
        };

        it('answers yes for the route that reaches the change through the second importer, and lists it first', async () => {
            const { entries } = await run();
            expect(entries[target][0]).toMatchObject({ route: 'POST /orders', calls: 'yes' });
            expect(entries[target][0].chain).toEqual([target, 'src/utils/order.ts', 'src/controllers/order.ts', 'src/routes/order.ts']);
        });

        it('answers no for routes reached only through the importer that does not call the changed member', async () => {
            const { entries } = await run();
            const rest = entries[target].slice(1);
            expect(rest.length).toBeGreaterThan(0);
            expect(rest.every((e) => e.calls === 'no')).toBe(true);
        });

        it('answers unknown, never no, when there are too many importer paths to check', async () => {
            const LAYERS = 4;
            const WIDTH = 3;
            const files: Record<string, string> = { 'src/utils/bag.ts': bag('item.price') };
            const name = (l: number, w: number) => `src/l${l}/f${w}.ts`;
            for (let l = 1; l <= LAYERS; l++) {
                for (let w = 0; w < WIDTH; w++) {
                    const below = l === 1 ? [['src/utils/bag.ts', 'BagUtils']] : Array.from({ length: WIDTH }, (_, k) => [name(l - 1, k), `d${k}`]);
                    const spec = (f: string) => f.replace('src/', '../').replace(/\.ts$/, '');
                    files[name(l, w)] = [...below.map(([f, id]) => `import ${id} from '${l === 1 ? '../utils/bag' : `../l${l - 1}/${f.split('/').pop()!.replace('.ts', '')}`}';`), `export default { v: 1, n: [${below.map(([, id]) => (l === 1 ? `${id}.other` : id)).join(', ')}] };`].join('\n');
                    void spec;
                }
            }
            files['src/routes/top.ts'] = router(Array.from({ length: WIDTH }, (_, k) => `import t${k} from '../l${LAYERS}/f${k}';`).join('\n'), ['router.get("/top", (q, s) => s.json([t0, t1, t2]));']);
            const head = { ...files, 'src/utils/bag.ts': bag('item.price * 2') };
            const { entries } = await entriesReaching({ base: treeOf(files), head: treeOf(head) }, [target], [target], () => lines(head[target], 'price * 2'));
            expect(entries[target].map((e) => [e.route, e.calls])).toEqual([['GET /top', 'unknown']]);
        });
    });

    describe('a file the reader cut at its byte limit (its exports sit past the cut)', () => {
        const target = 'src/utils/bag.ts';
        const bag = (price: string) => ['const BagUtils = {', '    changed(item) {', `        return { price: ${price} };`, '    },', '};', 'export default BagUtils;'].join('\n');
        // a 500 KB module (past the 384 KB read limit): the helper that calls the changed member is declared first, the object that exports it last
        const bigUtils = [
            "import BagUtils from './bag';",
            'const buildItems = (items) => items.map((i) => BagUtils.changed(i));',
            `const filler = '${'x'.repeat(500 * 1024)}';`,
            'const OrderUtils = { createItems: (items) => buildItems(items), other: () => filler };',
            'export default OrderUtils;',
        ].join('\n');
        const shop = (price: string) => ({
            [target]: bag(price),
            'src/utils/order.ts': bigUtils,
            'src/controllers/order.ts': ["import OrderUtils from '../utils/order';", 'export const createOrder = (req, res) => res.json(OrderUtils.createItems(req.body.items));'].join('\n'),
            'src/routes/order.ts': ["import { Router } from 'express';", "import { createOrder } from '../controllers/order';", 'const router = Router();', "router.post('/orders', createOrder);", 'export default router;'].join('\n'),
        });
        const cutAt = (files: Record<string, string>): RepoReader => ({ ...treeOf(files), read: async (path, max) => (path in files ? files[path].slice(0, max) : null) });

        it('answers unknown, never no, for a route that goes through it', async () => {
            const head = shop('item.price * 2');
            const { entries } = await entriesReaching({ base: cutAt(shop('item.price')), head: cutAt(head) }, [target], [target], () => lines(head[target], 'price * 2'));
            expect(entries[target].map((e) => [e.route, e.calls])).toEqual([['POST /orders', 'unknown']]);
        });
    });

    describe('a Nest controller given several use cases that all expose execute()', () => {
        // One controller, many injected use cases, every handler calls `this.<useCase>.execute()`. The broad answer (any
        // `.execute(`) says yes for each; the handler that calls it on the property holding the changed use case comes first.
        const useCase = (body: string) =>
            [
                "import { Injectable } from '@nestjs/common';",
                '@Injectable()',
                'export class UpdateReviewSettingsUseCase {',
                '    async execute(input: { key: string }) {',
                `        return ${body};`,
                '    }',
                '}',
            ].join('\n');
        const target = 'src/params/update-review-settings.use-case.ts';
        const ALL = ['FindParameter', 'CreateParameter', 'DeleteParameter', 'ListLabels', 'PreviewSummary', 'GetDefaults', 'GetScopes', 'SyncConfig', 'DownloadConfig'];
        const camel = (n: string) => n[0].toLowerCase() + n.slice(1);
        type Shape = { others?: string[]; extra?: string[]; ctor?: string[]; ctorBody?: string; head?: string; imports?: string[]; files?: Record<string, string> };
        const controller = ({ others = ALL, extra = [], ctor = [], ctorBody = '', head = 'export class ParametersController {', imports = [] }: Shape = {}) =>
            [
                "import { Body, Controller, Get, Post } from '@nestjs/common';",
                "import { UpdateReviewSettingsUseCase } from './update-review-settings.use-case';",
                ...imports,
                ...others.map((n) => `import { ${n}UseCase } from './${camel(n)}.use-case';`),
                "@Controller('parameters')",
                head,
                '    constructor(',
                ...others.map((n) => `        private readonly ${camel(n)}UseCase: ${n}UseCase,`),
                '        private readonly updateReviewSettingsUseCase: UpdateReviewSettingsUseCase,',
                ...ctor,
                `    ) {${ctorBody ? `\n        ${ctorBody}\n    ` : ''}}`,
                ...others.flatMap((n) => [`    @Get('/${camel(n)}')`, `    ${camel(n)}(@Body() body: any) {`, `        return this.${camel(n)}UseCase.execute(body);`, '    }']),
                "    @Post('/update-review-settings')",
                '    updateReviewSettings(@Body() body: any) {',
                '        return this.updateReviewSettingsUseCase.execute(body);',
                '    }',
                ...extra,
                '}',
            ].join('\n');
        const run = async (shape: Shape = {}) => {
            const files = {
                [target]: useCase('input.key'),
                ...Object.fromEntries((shape.others ?? ALL).map((n) => [`src/params/${camel(n)}.use-case.ts`, `export class ${n}UseCase {\n    async execute(input: unknown) {\n        return input;\n    }\n}`])),
                ...(shape.files ?? {}),
                'src/params/parameters.controller.ts': controller(shape),
            };
            const changed = useCase('input.key.trim()');
            const { entries } = await entriesReaching({ base: treeOf(files), head: treeOf({ ...files, [target]: changed }) }, [target], [target], () => lines(changed, 'trim()'));
            return entries[target].map((e) => [e.route, e.calls]);
        };

        it('puts the handler that runs the changed use case first, so the cut to the first candidates keeps it (3130)', async () => {
            const got = await run();
            // The broad answer (any `.execute(`) is still the answer: every handler says yes, as on main.
            expect(got).toEqual([
                ['POST /parameters/update-review-settings', 'yes'],
                ...['createParameter', 'deleteParameter', 'downloadConfig', 'findParameter', 'getDefaults', 'getScopes', 'listLabels'].map((n) => [`GET /parameters/${n}`, 'yes']),
            ]);
            expect(got).toHaveLength(ENTRY_FINDER_LIMITS.candidates);
        });

        it('does not count a handler that passes this along as a match: a crowd of them cannot push the right route out of the cut', async () => {
            const passThis = Array.from({ length: 9 }, (_, i) => [`    @Get('/n${i + 1}')`, `    n${i + 1}(@Body() body: any) {`, '        return this.findParameterUseCase.execute(body, this);', '    }']).flat();
            const right = ["    @Get('/a-right')", '    aRight(@Body() body: any) {', '        const s = this.updateReviewSettingsUseCase.withRetry();', '        return s.execute(body);', '    }'];
            expect(await run({ others: ['FindParameter'], extra: [...passThis, ...right] })).toEqual([
                ['POST /parameters/update-review-settings', 'yes'],
                ['GET /parameters/a-right', 'yes'],
                ['GET /parameters/findParameter', 'yes'],
                ...[1, 2, 3, 4, 5].map((i) => [`GET /parameters/n${i}`, 'yes']),
            ]);
        });

        // Every way a handler can reach the instance that the reviews found. None may lose its place: the route stays a
        // candidate with the broad answer's verdict, and only a handler matched on the holding property moves ahead.
        const through = (body: string, fields: string[] = []) => ["    @Post('/through')", '    through(@Body() body: any) {', `        ${body}`, '    }', ...fields];
        const settings = ['    private settings: any;'];
        const onInit = (code: string) => ['    onModuleInit() {', `        ${code}`, '    }'];
        const FORMS: [string, Shape, boolean, ('yes' | 'no')?][] = [
            ['a constructor alias of the parameter', { ctorBody: 'this.settings = updateReviewSettingsUseCase;', extra: through('return this.settings.execute(body);', settings) }, false],
            ['a constructor alias of the property', { ctorBody: 'this.settings = this.updateReviewSettingsUseCase;', extra: through('return this.settings.execute(body);', settings) }, false],
            ['an alias inside an if', { ctorBody: 'if (updateReviewSettingsUseCase) this.settings = updateReviewSettingsUseCase;', extra: through('return this.settings.execute(body);', settings) }, false],
            ['an alias inside a try', { ctorBody: 'try { this.settings = this.updateReviewSettingsUseCase; } catch {}', extra: through('return this.settings.execute(body);', settings) }, false],
            // A field initializer is a member whose refs reach the handler: the property match catches it.
            ['an alias in a field initializer', { extra: through('return this.settings.execute(body);', ['    private settings = this.updateReviewSettingsUseCase;']) }, true],
            ...[
                ['outside the constructor', 'this.settings = this.updateReviewSettingsUseCase;'],
                ['through a cast', 'this.settings = this.updateReviewSettingsUseCase as any;'],
                ['through a non-null assertion', 'this.settings = this.updateReviewSettingsUseCase!;'],
                ['through parentheses', 'this.settings = (this.updateReviewSettingsUseCase);'],
                ['through an element write', "this['settings'] = this.updateReviewSettingsUseCase;"],
                ['through Object.assign', 'Object.assign(this, { settings: this.updateReviewSettingsUseCase });'],
                ['through a local', 'const s = this.updateReviewSettingsUseCase; this.settings = s;'],
                ['through destructuring from this', 'const { updateReviewSettingsUseCase: u } = this; this.settings = u;'],
                ['through a nullish default', 'this.settings = this.updateReviewSettingsUseCase ?? null;'],
            ].map(([name, code]): [string, Shape, boolean] => [`an alias made ${name}`, { extra: through('return this.settings.execute(body);', [...settings, ...onInit(code)]) }, false]),
            ...[
                ['defaulted', 'this.settings = this.settings ?? null;'],
                ['wrapped', 'this.settings = wrap(this.settings);'],
                ['replaced by a call on itself', 'this.settings = this.settings.withRetry();'],
                ['overwritten', 'this.settings = this.findParameterUseCase;'],
            ].map(([name, code]): [string, Shape, boolean] => [`an alias ${name} after the first`, { ctorBody: `this.settings = this.updateReviewSettingsUseCase;\n        ${code}`, extra: through('return this.settings.execute(body);', settings) }, false]),
            ['this stored on itself', { ctorBody: 'this.self = this;', extra: through('return this.self.updateReviewSettingsUseCase.execute(body);', ['    private self: any;']) }, false],
            ['this spread into an object', { ctorBody: 'this.copy = { ...this };', extra: through('return this.copy.updateReviewSettingsUseCase.execute(body);', ['    private copy: any;']) }, false],
            ['an alias read into a local before it is overwritten', { ctorBody: 'this.settings = this.updateReviewSettingsUseCase;\n        const s = this.settings;\n        this.settings = this.findParameterUseCase;\n        this.kept = s;', extra: through('return this.kept.execute(body);', [...settings, '    private kept: any;']) }, false],
            ['a property assigned to itself', { ctorBody: 'this.updateReviewSettingsUseCase = this.updateReviewSettingsUseCase;', extra: through('return this.updateReviewSettingsUseCase.execute(body);') }, true],
            ['a helper method', { extra: [...through('return this.save(body);'), '    private save(body: any) {', '        return this.updateReviewSettingsUseCase.execute(body);', '    }'] }, true],
            ['the instance handed around', { extra: through('return [this.updateReviewSettingsUseCase].map((u) => u.execute(body));') }, true],
            // A bare `this` is no match: these keep the broad order.
            ['destructuring in the handler', { extra: through('const { updateReviewSettingsUseCase } = this; return updateReviewSettingsUseCase.execute(body);') }, false],
            ['a computed name', { extra: through("return this['updateReviewSettingsUseCase'].execute(body);") }, false],
            // The ninth review's forms.
            ['a fluent call on the property', { extra: through('const s = this.updateReviewSettingsUseCase.withRetry(); return s.execute(body);') }, false],
            ['a fluent call in a constructor alias', { ctorBody: 'this.settings = this.updateReviewSettingsUseCase.withRetry();', extra: through('return this.settings.execute(body);', settings) }, false],
            ['a fluent call in a field initializer', { extra: through('return this.settings.execute(body);', ['    private settings = this.updateReviewSettingsUseCase.withRetry();']) }, false],
            [
                'a property of a base class in another file',
                {
                    head: 'export class ParametersController extends BaseController {',
                    imports: ["import { BaseController } from './base.controller';"],
                    files: { 'src/params/base.controller.ts': "import { UpdateReviewSettingsUseCase } from './update-review-settings.use-case';\nexport class BaseController {\n    constructor(protected readonly baseU: UpdateReviewSettingsUseCase) {}\n}" },
                    extra: through('return this.baseU.execute(body);'),
                },
                false,
            ],
            // Main's broad answer already says no here (a constructor is no named member it follows); it is kept as main has it.
            ['an arrow made in the constructor', { ctorBody: 'this.run = (b: any) => this.updateReviewSettingsUseCase.execute(b);', extra: through('return this.run(body);', ['    private run: (b: any) => unknown;']) }, false, 'no'],
            [
                'an instance taken from the module ref while it is also injected',
                {
                    imports: ["import { ModuleRef } from '@nestjs/core';"],
                    ctor: ['        private readonly moduleRef: ModuleRef,'],
                    ctorBody: 'this.s = this.moduleRef.get(UpdateReviewSettingsUseCase);',
                    extra: through('return this.s.execute(body);', ['    private s: any;']),
                },
                false,
            ],
        ];
        const OTHERS = ['FindParameter', 'CreateParameter', 'DeleteParameter'];
        it.each(FORMS)('keeps the route of a handler reached by %s a candidate, in the broad order', async (_, shape, precise, verdict = 'yes') => {
            const got = await run({ ...shape, others: OTHERS });
            const rest = ['createParameter', 'deleteParameter', 'findParameter'].map((n) => [`GET /parameters/${n}`, 'yes']);
            const own = ['POST /parameters/update-review-settings', 'yes'];
            const handler = ['POST /parameters/through', verdict];
            // A handler matched on the holding property goes with the first; any other keeps the place the broad answer gives it.
            expect(got).toEqual(precise ? [handler, own, ...rest] : [own, ...rest, handler]);
        });
    });

    describe('a NestJS app that injects by token (the class is imported only by the module that binds it)', () => {
        // Consumers import the token from a contract file and @Inject it; only the module imports the implementations.
        const repo = (pick: string) =>
            [
                "import { Injectable } from '@nestjs/common';",
                "import { ITeamRepository } from '../domain/team.repository.contract';",
                '@Injectable()',
                'export class TeamDatabaseRepository implements ITeamRepository {',
                '    async findFirstOfOrg(orgId: string) {',
                '        const teams = await this.all(orgId);',
                `        return ${pick};`,
                '    }',
                '    async all(orgId: string) {',
                '        return [{ orgId, status: "active" }];',
                '    }',
                '}',
            ].join('\n');
        const target = 'src/teams/infrastructure/team.repository.ts';
        const app = (bindings: string, extra: Record<string, string> = {}, moduleImports: string[] = []) => ({
            'src/teams/domain/team.repository.contract.ts': "export const TEAM_REPOSITORY_TOKEN = Symbol.for('TeamRepository');\nexport interface ITeamRepository { findFirstOfOrg(orgId: string): Promise<unknown>; all(orgId: string): Promise<unknown[]>; }",
            'src/teams/domain/team.service.contract.ts': "export const TEAM_SERVICE_TOKEN = Symbol.for('TeamService');\nexport interface ITeamService { findFirstOfOrg(orgId: string): Promise<unknown>; count(orgId: string): Promise<number>; }",
            [target]: repo("teams.find((t) => t.status === 'active')"),
            'src/teams/infrastructure/team.service.ts': [
                "import { Inject, Injectable } from '@nestjs/common';",
                "import { ITeamRepository, TEAM_REPOSITORY_TOKEN } from '../domain/team.repository.contract';",
                '@Injectable()',
                'export class TeamService {',
                '    constructor(@Inject(TEAM_REPOSITORY_TOKEN) private readonly teamRepository: ITeamRepository) {}',
                '    findFirstOfOrg(orgId: string) {',
                '        return this.teamRepository.findFirstOfOrg(orgId);',
                '    }',
                '    async count(orgId: string) {',
                '        return 3;',
                '    }',
                '}',
            ].join('\n'),
            'src/teams/team.module.ts': [
                "import { Module } from '@nestjs/common';",
                "import { TEAM_REPOSITORY_TOKEN } from './domain/team.repository.contract';",
                "import { TEAM_SERVICE_TOKEN } from './domain/team.service.contract';",
                "import { TeamDatabaseRepository } from './infrastructure/team.repository';",
                "import { TeamService } from './infrastructure/team.service';",
                "import { TeamController } from './team.controller';",
                ...moduleImports,
                `@Module({ controllers: [TeamController], providers: [${bindings}] })`,
                'export class TeamModule {}',
            ].join('\n'),
            'src/teams/team.controller.ts': [
                "import { Controller, Get, Inject, Query } from '@nestjs/common';",
                "import { ITeamService, TEAM_SERVICE_TOKEN } from './domain/team.service.contract';",
                "@Controller('teams')",
                'export class TeamController {',
                '    constructor(@Inject(TEAM_SERVICE_TOKEN) private readonly teams: ITeamService) {}',
                "    @Get('first')",
                "    first(@Query('org') org: string) {",
                '        return this.teams.findFirstOfOrg(org);',
                '    }',
                "    @Get('count')",
                "    count(@Query('org') org: string) {",
                '        return this.teams.count(org);',
                '    }',
                '}',
            ].join('\n'),
            // A barrel that re-exports the module, imported by an unrelated controller for a constant: the module tree is no way up.
            'src/teams/index.ts': "export * from './team.module';\nexport const TEAMS_PAGE_SIZE = 20;",
            'src/status/status.controller.ts': "import { Controller, Get } from '@nestjs/common';\nimport { TEAMS_PAGE_SIZE } from '../teams';\n@Controller('status')\nexport class StatusController {\n    @Get()\n    status() {\n        return { pageSize: TEAMS_PAGE_SIZE };\n    }\n}",
            'src/app.module.ts': "import { Module } from '@nestjs/common';\nimport { TeamModule } from './teams';\n@Module({ imports: [TeamModule] })\nexport class AppModule {}",
            ...extra,
        });
        const BY_TOKEN = '{ provide: TEAM_SERVICE_TOKEN, useClass: TeamService }, { provide: TEAM_REPOSITORY_TOKEN, useClass: TeamDatabaseRepository }';
        const changed = repo("teams.find((t) => t.status === 'active') ?? teams[0]");

        it('reaches the route whose handler runs the changed method through the injected tokens, and not through the module tree', async () => {
            const files = app(BY_TOKEN);
            const head = { ...files, [target]: changed };
            const { routes, entries } = await entriesReaching({ base: treeOf(files), head: treeOf(head) }, [target], [target], () => lines(changed, '?? teams[0]'));
            expect(entries[target].map((e) => [e.route, e.calls])).toEqual([
                ['GET /teams/first', 'yes'],
                ['GET /teams/count', 'no'],
            ]);
            expect(entries[target][0].chain).toEqual([target, 'src/teams/infrastructure/team.service.ts', 'src/teams/team.controller.ts']);
            expect(routes[target].map((r) => r.file)).not.toContain('src/status/status.controller.ts');
        });

        it('follows a factory provider and a class injected by its type', async () => {
            // The service is bound by a factory that is given the class; the controller asks for the abstract class by type.
            const factory = '{ provide: TEAM_REPOSITORY_TOKEN, useClass: TeamDatabaseRepository }, { provide: TeamReader, inject: [TeamService], useFactory: (s: TeamService) => s }';
            const files = app(factory, {
                'src/teams/domain/team.reader.ts': 'export abstract class TeamReader {\n    abstract findFirstOfOrg(orgId: string): Promise<unknown>;\n    abstract count(orgId: string): Promise<number>;\n}',
                'src/teams/team.controller.ts': [
                    "import { Controller, Get, Query } from '@nestjs/common';",
                    "import { TeamReader } from './domain/team.reader';",
                    "@Controller('teams')",
                    'export class TeamController {',
                    '    constructor(private readonly teams: TeamReader) {}',
                    "    @Get('first')",
                    "    first(@Query('org') org: string) {",
                    '        return this.teams.findFirstOfOrg(org);',
                    '    }',
                    "    @Get('count')",
                    "    count(@Query('org') org: string) {",
                    '        return this.teams.count(org);',
                    '    }',
                    '}',
                ].join('\n'),
            }, ["import { TeamReader } from './domain/team.reader';"]);
            const head = { ...files, [target]: changed };
            const { entries } = await entriesReaching({ base: treeOf(files), head: treeOf(head) }, [target], [target], () => lines(changed, '?? teams[0]'));
            expect(entries[target].map((e) => [e.route, e.calls])).toEqual([
                ['GET /teams/first', 'yes'],
                ['GET /teams/count', 'no'],
            ]);
        });
    });
});
