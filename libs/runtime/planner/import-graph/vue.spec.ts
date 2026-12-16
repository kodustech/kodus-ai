import { scriptOf, vueRouterRoutes } from './vue';

describe('Vue components and vue-router tables', () => {
    it('reads the imports of a component from its script and script setup blocks, not its template', () => {
        const sfc = "<template><Foo /></template>\n<script>\nimport a from './a';\n</script>\n<script setup lang=\"ts\">\nimport B from './b.vue';\n</script>";
        expect(scriptOf('x/Page.vue', sfc)).toBe("\nimport a from './a';\n\n\nimport B from './b.vue';\n");
    });

    it('leaves the text of a file that is not a component as it is', () => {
        expect(scriptOf('x/a.ts', "import a from './a';")).toBe("import a from './a';");
    });

    it('maps each lazy page of a table to its route, children joined to their parent', () => {
        const table = `import type { RouteRecordRaw } from 'vue-router';
const routes: RouteRecordRaw[] = [
  { path: '/profile', component: () => import('layouts/main.vue'), children: [{ path: '', component: () => import('pages/profile/page.vue') }] },
  { path: '/store-admin', component: () => import('layouts/main.vue'), children: [
    { path: '', redirect: '/store-admin/profile' },
    { path: 'profile', component: () => import('@acme/commons/admin/profilePage.vue') },
    { path: '/absolute', component: () => import('pages/abs.vue') },
  ] },
  { path: '/:pathMatch(.*)*', component: () => import('pages/404.vue') },
];
export default routes;`;
        expect(Object.fromEntries(vueRouterRoutes('src/router/routes.ts', table)!)).toEqual({
            'layouts/main.vue': ['GET /profile', 'GET /store-admin'],
            'pages/profile/page.vue': ['GET /profile'],
            '@acme/commons/admin/profilePage.vue': ['GET /store-admin/profile'],
            'pages/abs.vue': ['GET /absolute'],
        });
    });

    it('maps a page imported by name and named views to their route', () => {
        const table = `import { createRouter } from 'vue-router';
import Home from './views/Home.vue';
export default createRouter({ routes: [{ path: '/', components: { default: Home, side: () => import('./views/Side.vue') } }] });`;
        expect(Object.fromEntries(vueRouterRoutes('src/router.ts', table)!)).toEqual({ './views/Home.vue': ['GET /'], './views/Side.vue': ['GET /'] });
    });

    it('reads no table from a file that imports nothing from vue-router', () => {
        expect(vueRouterRoutes('src/menu.ts', "export const items = [{ path: '/x', component: () => import('./x.vue') }];")).toBeUndefined();
    });
});
