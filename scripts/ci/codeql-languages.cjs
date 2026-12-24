const { execFileSync } = require('node:child_process');
const all = ['actions', 'javascript-typescript', 'python'];

function languages(files) {
    const selected = new Set();
    for (const file of files) {
        const matches = new Set();
        if (
            /^\.github\/(codeql\/|workflows\/codeql\.yml$)|^scripts\/ci\/codeql-languages\.cjs$/.test(
                file,
            )
        )
            return all;
        if (/^\.github\/workflows\/|(^|\/)action\.ya?ml$/i.test(file))
            matches.add('actions');
        if (
            /\.(py[wix]?|ipynb)$|(^|\/)(pyproject\.toml|requirements[^/]*\.txt|setup\.cfg|Pipfile.*|poetry\.lock|uv\.lock)$/i.test(
                file,
            )
        )
            matches.add('python');
        if (
            /\.[cm]?[jt]sx?$|\.(html?|vue|svelte|astro|json|es6|es)$/i.test(
                file,
            ) ||
            /(^|\/)(pnpm-.*\.yaml|yarn\.lock)$/.test(file)
        )
            matches.add('javascript-typescript');
        if (!matches.size) return all;
        for (const language of matches) selected.add(language);
    }
    // An unrecognized diff must never disable scanning.
    return selected.size ? [...selected] : all;
}

if (require.main === module) {
    let result = all;
    if (process.env.GITHUB_EVENT_NAME === 'pull_request') {
        // GitHub checks out the synthetic merge. Its first parent is the base
        // for this run, even if the PR changes while it waits in the queue.
        try {
            const diff = execFileSync(
                'git',
                ['diff', '--no-renames', '--name-only', '-z', 'HEAD^1', 'HEAD'],
                { encoding: 'utf8' },
            );
            result = languages(diff.split('\0').filter(Boolean));
        } catch {
            console.warn(
                'Could not determine PR files, scanning all languages.',
            );
        }
    }
    console.log('languages=' + JSON.stringify(result));
}
module.exports = languages;
