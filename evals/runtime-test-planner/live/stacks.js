// The two sides of a live case on this machine: a checkout of the base commit
// and one of the base with the case's patch committed on top (a local commit,
// never pushed), each booted as its own compose project with the recipe's
// compose files and the cell's start command (`up -d --no-build --wait`).
//
// Both sides run at once (the replay plays them in parallel), so an override
// takes away what two projects of one compose file would share on one host:
// the published host ports and the image tags. Networks are already the
// project's own in the kodus-ai overlay, and it names no container.
const fs = require('fs');
const path = require('path');
const { runCommand } = require('./local-env');

const RECIPE_PATH = '.kodus/workspace.runtime.yaml';

async function git(dir, ...args) {
    const r = await runCommand('git', ['-C', dir, ...args]);
    if (r.code !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.slice(-400)}`);
    return r.stdout.trim();
}

/** A detached worktree of `repo` at `sha` in `dir`, reused when it is already there at that commit. */
async function checkout(repo, dir, sha) {
    if (fs.existsSync(path.join(dir, '.git'))) {
        await git(dir, 'checkout', '-q', '--detach', '-f', sha);
        await git(dir, 'clean', '-qfd');
        return;
    }
    await git(repo, 'worktree', 'add', '-q', '--detach', dir, sha);
}

/** The head side: the base with the case's patches applied and committed locally (one commit); its sha. */
async function headOf(repo, dir, baseSha, patchFiles) {
    const files = [].concat(patchFiles);
    await checkout(repo, dir, baseSha);
    for (const f of files) await git(dir, 'apply', '--index', f);
    await git(dir, '-c', 'user.name=eval', '-c', 'user.email=eval@localhost', 'commit', '-q', '-m', `eval case ${files.map((f) => path.basename(f)).join(' ')}`);
    return git(dir, 'rev-parse', 'HEAD');
}

/** The override for one side: no host port, and image names of its own for what it builds. */
async function overrideFor(project, dir, files) {
    const r = await runCommand('docker', ['compose', '-p', project, '--project-directory', dir, ...files.flatMap((f) => ['-f', f]), 'config', '--format', 'json']);
    if (r.code !== 0) throw new Error(`${project}: compose config failed: ${r.stderr.slice(-400)}`);
    const services = JSON.parse(r.stdout).services ?? {};
    const lines = ['services:'];
    for (const [name, s] of Object.entries(services)) {
        const parts = [];
        if (s.build) parts.push(`        image: kodus-live-${project}-${name}:latest`);
        if (s.ports?.length) parts.push('        ports: !reset []');
        if (parts.length) lines.push(`    ${name}:`, ...parts);
    }
    const file = path.join(dir, '.kodus-live.override.yml');
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
    return file;
}

/**
 * Builds and boots one side; answers the Stack the env takes and the recipe's
 * targets (the agent's `targets`). `parseRecipe` is production's.
 */
async function bootSide({ project, dir, parseRecipe, log }) {
    const parsed = parseRecipe(fs.readFileSync(path.join(dir, RECIPE_PATH), 'utf8'));
    if (!parsed.ok) throw new Error(`${project}: ${parsed.error}`);
    const recipe = parsed.recipe;
    const files = recipe.composeFiles.map((f) => path.join(dir, f));
    files.push(await overrideFor(project, dir, files));
    const compose = ['compose', '-p', project, '--project-directory', dir, ...files.flatMap((f) => ['-f', f])];
    await runCommand('docker', [...compose, 'down', '-v', '--remove-orphans'], { timeoutMs: 300_000 });
    for (const v of (await runCommand('docker', ['volume', 'ls', '-q', '--filter', `name=^${project}_`])).stdout.split('\n').filter(Boolean)) {
        await runCommand('docker', ['volume', 'rm', '-f', v]);
    }
    let t = Date.now();
    const built = await runCommand('docker', [...compose, 'build'], { timeoutMs: 3_600_000 });
    if (built.code !== 0) throw new Error(`${project}: build failed: ${built.stderr.slice(-800)}`);
    log(`${project}: built in ${Math.round((Date.now() - t) / 1000)} s`);
    t = Date.now();
    const up = await runCommand('docker', [...compose, 'up', '-d', '--no-build', '--wait', '--wait-timeout', '1200'], { timeoutMs: 1_300_000 });
    if (up.code !== 0) throw new Error(`${project}: up --wait failed: ${up.stderr.slice(-800)}`);
    log(`${project}: ready in ${Math.round((Date.now() - t) / 1000)} s`);
    return {
        stack: { project, dir, files, publicService: recipe.public[0] },
        recipe,
        recipeText: fs.readFileSync(path.join(dir, RECIPE_PATH), 'utf8'),
        targets: recipe.expose.map((e) => ({ service: e.service, port: e.port, kind: e.kind })),
    };
}

async function downSide(stack) {
    await runCommand('docker', ['compose', '-p', stack.project, '--project-directory', stack.dir, ...stack.files.flatMap((f) => ['-f', f]), 'down', '-v', '--remove-orphans'], { timeoutMs: 300_000 });
    for (const v of (await runCommand('docker', ['volume', 'ls', '-q', '--filter', `name=^${stack.project}_`])).stdout.split('\n').filter(Boolean)) {
        await runCommand('docker', ['volume', 'rm', '-f', v]);
    }
}

module.exports = { checkout, headOf, bootSide, downSide, overrideFor, RECIPE_PATH };
