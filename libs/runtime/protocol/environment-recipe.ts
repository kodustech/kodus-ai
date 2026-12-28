import * as yaml from 'js-yaml';
import type { BakeBindings } from '@libs/runtime/contracts/environment-bindings';
import { parseRecipe, type RecipeDoc } from './recipe';
import { UNTRUSTED_YAML } from './yaml-limits';

/** Overlay product-owned plain bindings on a copy. Always validate the merged text through the ordinary recipe parser. */
export function configuredRecipe(content: string, bindings: BakeBindings | undefined): string {
    if (!bindings || !Object.keys(bindings.app).length || !parseRecipe(content).ok) return content;
    const doc = yaml.load(content, { ...UNTRUSTED_YAML, schema: yaml.CORE_SCHEMA }) as RecipeDoc;
    const services = doc.services ?? {};
    const compose = services.compose ?? {};
    return yaml.dump(
        {
            ...doc,
            services: { ...services, compose: { ...compose, env: { ...compose.env, ...bindings.app } } },
            ...(doc.suite ? { suite: { ...doc.suite, env: { ...doc.suite.env, ...bindings.both } } } : {}),
        },
        { noRefs: true },
    );
}
