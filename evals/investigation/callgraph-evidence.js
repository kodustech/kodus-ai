function decodeXml(value) {
    return String(value || '')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
}

function xmlAttributes(source) {
    const attributes = {};
    const matcher = /([\w-]+)="([^"]*)"/g;
    let match;
    while ((match = matcher.exec(source))) {
        attributes[match[1]] = decodeXml(match[2]);
    }
    return attributes;
}

// The audit's own test classification. kodus-graph marks a node `is_test`
// by per-language rules (Go `Test*` in `*_test.go`, Python `test_*`, Swift,
// Kotlin and Scala `test` anywhere in the path, Java/C#/Rust test
// annotations) and ranks every caller from a file that holds a test node
// as a test. The XML carries none of that, so these cover the common
// layouts: test directories, .NET `X.Tests/` and Xcode `XTests/`, JS/TS
// `*.test.*`/`*.spec.*`, Go `*_test.go`, Python `test_*.py`/`*_test.py` and
// Django's `tests.py`.
const TEST_FILE_PATTERNS = [
    /(?:^|\/)(?:__tests__|test|tests|spec)(?:\/|$)/i,
    /(?:^|\/)[^/]*Tests\//,
    /\.(?:test|spec)\.[^/]+$/i,
    /_test\.go$/,
    /(?:^|\/)test_[^/]*\.py$/,
    /_test\.py$/,
    /(?:^|\/)tests\.py$/,
];

// A Python `test_*` function. kodus-graph then treats every caller from its
// file as a test, so the audit labels the whole file (see testFilesByName).
function isPythonTestName(file, name) {
    const last = String(name || '')
        .split(/[.:]/)
        .pop();
    return /\.py$/.test(file) && /^test_/.test(last);
}

function isTestFile(file) {
    return TEST_FILE_PATTERNS.some((pattern) => pattern.test(file));
}

/** Python files that hold a `test_*` caller anywhere in the graph. */
function testFilesByName(changedFunctions) {
    const files = new Set();
    for (const changedFunction of changedFunctions) {
        for (const caller of changedFunction.callers) {
            if (isPythonTestName(caller.file, caller.name)) {
                files.add(caller.file);
            }
        }
    }
    return files;
}

function numberAttribute(attributes, name) {
    const value = Number(attributes[name]);
    return Number.isFinite(value) ? value : undefined;
}

function relations(body, tag, includesLine) {
    const items = [];
    const matcher = new RegExp(`<${tag}\\b([^>]*)\\/?\\s*>`, 'g');
    let match;
    while ((match = matcher.exec(body))) {
        const attributes = xmlAttributes(match[1]);
        if (!attributes.name || !attributes.file) {
            continue;
        }

        const relation = {
            name: attributes.name,
            file: attributes.file,
        };
        if (includesLine) {
            const line = numberAttribute(attributes, 'line');
            if (line !== undefined) {
                relation.line = line;
            }
        }
        const confidence = numberAttribute(attributes, 'confidence');
        if (confidence !== undefined) {
            relation.confidence = confidence;
        }
        items.push(relation);
    }
    return items;
}

function auditCallGraphEvidence(xml) {
    if (typeof xml !== 'string' || !xml.includes('<CallGraph>')) {
        return {
            available: false,
            changedFunctions: [],
            orderingViolations: [],
        };
    }

    const changedFunctions = [];
    const matcher = /<ChangedFunction\b([^>]*)>([\s\S]*?)<\/ChangedFunction>/g;
    let match;
    while ((match = matcher.exec(xml))) {
        const attributes = xmlAttributes(match[1]);
        if (!attributes.name || !attributes.file) {
            continue;
        }
        changedFunctions.push({
            name: attributes.name,
            file: attributes.file,
            callers: relations(match[2], 'Caller', true),
            callees: relations(match[2], 'Callee', false),
        });
    }

    const namedTestFiles = testFilesByName(changedFunctions);
    for (const changedFunction of changedFunctions) {
        for (const caller of changedFunction.callers) {
            caller.isTest =
                isTestFile(caller.file) || namedTestFiles.has(caller.file);
        }
    }

    const orderingViolations = [];
    for (const changedFunction of changedFunctions) {
        const testIndex = changedFunction.callers.findIndex(
            (caller) => caller.isTest,
        );
        const productionIndex = changedFunction.callers.findIndex(
            (caller, index) => index > testIndex && !caller.isTest,
        );
        if (testIndex < 0 || productionIndex < 0) {
            continue;
        }
        orderingViolations.push({
            changedFunction: {
                name: changedFunction.name,
                file: changedFunction.file,
            },
            firstTestCaller: pickIdentity(changedFunction.callers[testIndex]),
            firstProductionCaller: pickIdentity(
                changedFunction.callers[productionIndex],
            ),
        });
    }

    return {
        available: true,
        changedFunctions,
        orderingViolations,
    };
}

function pickIdentity(relation) {
    return {
        name: relation.name,
        file: relation.file,
    };
}

function sameIdentity(left, right) {
    return left.name === right.name && left.file === right.file;
}

function validateRequirement(requirement) {
    if (!requirement || typeof requirement !== 'object') {
        throw new Error('call graph expectation requirement must be an object');
    }
    if (
        requirement.relation !== 'caller' &&
        requirement.relation !== 'callee'
    ) {
        throw new Error(
            'call graph expectation relation must be caller or callee',
        );
    }
    for (const field of ['source', 'target']) {
        const value = requirement[field];
        if (
            !value ||
            typeof value.name !== 'string' ||
            typeof value.file !== 'string'
        ) {
            throw new Error(
                `call graph expectation ${field} must include name and file`,
            );
        }
    }
}

function requiredRelations(manifest, caseId) {
    validateManifest(manifest);
    const caseExpectation = manifest.cases[caseId];
    return caseExpectation ? caseExpectation.required : [];
}

function validateManifest(manifest) {
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw new Error('call graph expectation manifest must be an object');
    }
    if (
        !manifest.cases ||
        typeof manifest.cases !== 'object' ||
        Array.isArray(manifest.cases)
    ) {
        throw new Error(
            'call graph expectation manifest cases must be an object',
        );
    }
    for (const [caseId, caseExpectation] of Object.entries(manifest.cases)) {
        if (!caseExpectation || !Array.isArray(caseExpectation.required)) {
            throw new Error(
                `call graph expectation case ${caseId} required must be an array`,
            );
        }
        for (const requirement of caseExpectation.required) {
            validateRequirement(requirement);
        }
    }
}

function evaluateCallGraphExpectations(xml, manifest, caseId) {
    const audit = auditCallGraphEvidence(xml);
    const required = requiredRelations(manifest, caseId);
    const missing = [];
    let matched = 0;

    for (const requirement of required) {
        // Overloads share a name and file, so any matching source counts.
        const found = audit.changedFunctions
            .filter((changedFunction) =>
                sameIdentity(changedFunction, requirement.source),
            )
            .some((source) =>
                (source[`${requirement.relation}s`] ?? []).some((item) =>
                    sameIdentity(item, requirement.target),
                ),
            );
        if (found) {
            matched += 1;
        } else {
            missing.push(requirement);
        }
    }

    return {
        available: audit.available,
        required: required.length,
        matched,
        missing,
        orderingViolations: audit.orderingViolations,
    };
}

function auditCallGraphCases(tests, manifest) {
    validateManifest(manifest);
    const rows = tests
        .map((test) => {
            const vars = test?.vars || {};
            const caseId = vars.caseId || test.description || 'unknown-case';
            if (!Object.hasOwn(manifest.cases, caseId)) {
                return null;
            }
            return {
                caseId,
                ...evaluateCallGraphExpectations(
                    vars.callGraph,
                    manifest,
                    caseId,
                ),
            };
        })
        .filter(Boolean);

    return {
        cases: rows.length,
        availableCases: rows.filter((row) => row.available).length,
        unavailableCases: rows.filter((row) => !row.available).length,
        required: rows.reduce((sum, row) => sum + row.required, 0),
        matched: rows.reduce((sum, row) => sum + row.matched, 0),
        missing: rows.reduce((sum, row) => sum + row.missing.length, 0),
        orderingViolations: rows.reduce(
            (sum, row) => sum + row.orderingViolations.length,
            0,
        ),
        rows,
    };
}

module.exports = {
    auditCallGraphEvidence,
    auditCallGraphCases,
    evaluateCallGraphExpectations,
};
