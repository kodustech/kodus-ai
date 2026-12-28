import { outsideSuitePaths, workflowPaths } from '../application/suite-ci-paths';
import { validSuitePolicy } from '@libs/runtime/contracts/suite-ci-events';

it('uses only supported positive patterns and runs on unrecognized workflow filters', () => {
    const paths = workflowPaths('on: {pull_request: {paths: ["app/**", "ci/check*", "submodule"]}}');
    expect(paths).toEqual(['app/**','ci/check*','submodule']);
    const outside = (path: string) => outsideSuitePaths(paths, { files: [{ path }], truncated: false }, 1);
    for (const file of ['app/src/file.ts', 'ci/check.sh', 'submodule']) expect(outside(file)).toBe(false);
    for (const file of ['app2/index', 'ci/check/file', 'submodule/file']) expect(outside(file)).toBe(true);
    for (const content of [null, 'on: [', 'on: {pull_request: {paths: ["!app/**"]}}']) expect(workflowPaths(content)).toBeUndefined();
    for (const bad of [{merge:'yes'}, {paths:[]}, {workflow:'../file.yml'}, {paths:['foo'],workflow:'.github/workflows/test.yml'}, {no:true}]) expect(validSuitePolicy(bad)).toBe(false);
    expect(validSuitePolicy({merge:true,workflow:'.github/workflows/test.yaml'})).toBe(true);
});
