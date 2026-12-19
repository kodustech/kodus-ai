import { RemoteCommands } from '@libs/code-review/infrastructure/adapters/services/collectCrossFileContexts.service';

import {
    extractContentWindow,
    extractModifiedFunctionNames,
    generateCallGraphGrep,
    readSnippetWindow,
} from './repo-slices';

/**
 * Coverage for the four repository-slice primitives the Kody Rules retriever
 * builds on.
 */

function commands(overrides: Partial<RemoteCommands> = {}): RemoteCommands {
    return {
        grep: jest.fn(async () => ''),
        read: jest.fn(async () => ''),
        listDir: jest.fn(async () => ''),
        ...overrides,
    };
}

describe('extractContentWindow', () => {
    const content = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].join('\n');

    it('returns a 1-based numbered window centered on the line', () => {
        expect(extractContentWindow(content, 4, 1)).toBe('3: c\n4: d\n5: e');
    });

    it('clamps the start to line 1', () => {
        expect(extractContentWindow(content, 1, 2)).toBe('1: a\n2: b\n3: c');
    });

    it('clamps the end to the last line', () => {
        expect(extractContentWindow(content, 7, 2)).toBe('5: e\n6: f\n7: g');
    });

    it('returns an empty string for empty content', () => {
        expect(extractContentWindow('', 3, 5)).toBe('');
    });
});

describe('readSnippetWindow', () => {
    it('reads the clamped window and returns its content', async () => {
        const read = jest.fn(async () => 'body');
        const result = await readSnippetWindow(
            commands({ read }),
            'src/a.ts',
            2,
            10,
        );

        expect(result).toBe('body');
        expect(read).toHaveBeenCalledWith('src/a.ts', 1, 12);
    });

    it('returns an empty string when the read comes back blank', async () => {
        const result = await readSnippetWindow(
            commands({ read: jest.fn(async () => '   \n  ') }),
            'src/a.ts',
            20,
            5,
        );

        expect(result).toBe('');
    });

    it('returns an empty string when the read throws', async () => {
        const result = await readSnippetWindow(
            commands({
                read: jest.fn(async () => {
                    throw new Error('sandbox gone');
                }),
            }),
            'src/a.ts',
            20,
            5,
        );

        expect(result).toBe('');
    });
});

describe('extractModifiedFunctionNames', () => {
    it('names the definitions a hunk added, with their new-file line', () => {
        const result = extractModifiedFunctionNames([
            {
                filename: 'src/a.ts',
                patch: [
                    '@@ -1,2 +1,3 @@',
                    ' const x = 1;',
                    '+export function renderInvoice(): void {}',
                    ' const y = 2;',
                ].join('\n'),
            },
        ]);

        expect(result).toEqual([
            { name: 'renderInvoice', file: 'src/a.ts', line: 2 },
        ]);
    });

    it('drops short and noise names', () => {
        const result = extractModifiedFunctionNames([
            {
                filename: 'src/a.ts',
                patch: [
                    '@@ -1,1 +1,3 @@',
                    '+function run() {}',
                    '+function process() {}',
                    '+function ab() {}',
                ].join('\n'),
            },
        ]);

        expect(result).toEqual([]);
    });

    it('dedups a repeated name, first occurrence wins', () => {
        const result = extractModifiedFunctionNames([
            {
                filename: 'src/a.ts',
                patch: [
                    '@@ -1,1 +1,2 @@',
                    '+export function renderInvoice(): void {}',
                ].join('\n'),
            },
            {
                filename: 'src/b.ts',
                patch: [
                    '@@ -1,1 +1,2 @@',
                    '+export function renderInvoice(): void {}',
                ].join('\n'),
            },
        ]);

        expect(result).toEqual([
            { name: 'renderInvoice', file: 'src/a.ts', line: 1 },
        ]);
    });

    const namesOf = (added: string, filename = 'src/a.ts') =>
        extractModifiedFunctionNames([
            {
                filename,
                patch: ['@@ -10,2 +10,3 @@', ' const a = 1;', added].join('\n'),
            },
        ]).map((r) => r.name);

    it.each([
        [
            'an async function',
            '+export async function chargeCard(amount) {',
            'chargeCard',
        ],
        [
            'a default-exported async function',
            '+export default async function SettingsPage({ params }) {',
            'SettingsPage',
        ],
        [
            'a function with no export',
            '+async function loadInvoices() {',
            'loadInvoices',
        ],
        [
            'an arrow function bound to a const',
            '+const renderCard = (value: Card) => {',
            'renderCard',
        ],
        [
            'an async arrow function',
            '+const fetchUser = async () => {',
            'fetchUser',
        ],
        [
            'an exported arrow hook',
            '+export const useBilling = () => useContext(Billing);',
            'useBilling',
        ],
        [
            'an arrow function whose parameters continue below',
            '+export const setupTakeaway = (',
            'setupTakeaway',
        ],
        [
            'an arrow function inside a hook wrapper',
            '+  const handleSubmit = useCallback(async (values) => {',
            'handleSubmit',
        ],
        [
            'a function expression',
            '+const formatInvoice = function (invoice) {',
            'formatInvoice',
        ],
        [
            'an exported interface',
            '+export interface InvoiceLine {',
            'InvoiceLine',
        ],
        ['a type alias', '+export type InvoiceId = string;', 'InvoiceId'],
        ['an exported enum', '+export enum InvoiceState {', 'InvoiceState'],
        [
            'a Rust pub fn',
            '+pub fn charge_card(amount: u64) -> u64 {',
            'charge_card',
        ],
        [
            'a Rust pub(crate) async fn',
            '+pub(crate) async fn load_user(id: u64) {',
            'load_user',
        ],
        ['a Rust struct', '+pub struct InvoiceLine {', 'InvoiceLine'],
        [
            'a Kotlin suspend fun',
            '+    suspend fun loadUser(id: Long): User {',
            'loadUser',
        ],
        [
            'a Kotlin extension fun',
            '+fun String.capitalizeFirst(): String {',
            'capitalizeFirst',
        ],
        ['a Kotlin data class', '+data class Invoice(val id: Long)', 'Invoice'],
        ['a Python async def', '+async def fetch_user(user_id):', 'fetch_user'],
        ['a Ruby class method', '+  def self.find_active', 'find_active'],
        [
            'a class method with no keyword',
            '+  async chargeCard(amount: number): Promise<void> {',
            'chargeCard',
        ],
        [
            'a Java method with no modifier',
            '+    void recalculateTotals(Invoice invoice) {',
            'recalculateTotals',
        ],
        [
            'a C# property',
            '+    public decimal TotalAmount { get; set; }',
            'TotalAmount',
        ],
        ['a Go type', '+type InvoiceStore struct {', 'InvoiceStore'],
    ])('names %s', (_label, added, name) => {
        expect(namesOf(added)).toEqual([name]);
    });

    it.each([
        ['a test callback', '+    it("charges the card", () => {'],
        ['a call whose arguments continue below', '+        expect('],
        ['a mock function', '+    getRuntimeEntitlement: jest.fn(),'],
        [
            'a callback passed to map',
            '+    const ids = orders.map((order) => order.id);',
        ],
        [
            'a call whose arguments continue below, bound to a const',
            '+    const invoice = await loadInvoice(',
        ],
        ['an if block', '+    if (invoice.total > 0) {'],
        ['an else-if block', '+    } else if (invoice.total > 0) {'],
        ['a for-of loop', '+    for (const step of steps) {'],
        [
            'the word module in a string',
            `+    "Error: Cannot find module 'express'",`,
        ],
        ['a CommonJS export', '+module.exports = nextConfig;'],
        [
            'a describe block with a function callback',
            '+  describe("invoices", function () {',
        ],
        [
            'a constructor',
            '+  constructor(private readonly invoices: InvoiceRepository) {',
        ],
        [
            'a comment that mentions a function',
            '+  // this function recalculates the totals',
        ],
        [
            'a destructured state hook',
            '+  const [selected, setSelected] = useState(null);',
        ],
        [
            'a computed value',
            '+  const totalAmount = (subtotal + shipping) * rate;',
        ],
        ['a C# foreach loop', '+        foreach (var row in rows) {'],
        ['a PHP foreach loop', '+        foreach ($rows as $row) {'],
        ['a Java synchronized block', '+        synchronized (lock) {'],
        ['a PHP elseif block', '+        elseif ($total > 0) {'],
        ['a C# using block', '+        using (connection) {'],
        ['a C# fixed block', '+        fixed (byte* p = buffer) {'],
        ['a C# checked block', '+        checked (total) {'],
        ['a C# unchecked block', '+        unchecked (total) {'],
        ['a C++ if constexpr block', '+        if constexpr (N > 0) {'],
        ['an unless block', '+        unless (done) {'],
        ['an until loop', '+        until (done) {'],
    ])('names nothing for %s', (_label, added) => {
        expect(namesOf(added)).toEqual([]);
    });

    it.each([
        ['a C# lock block', 'lock (gate) {'],
        ['a Kotlin when block', 'when (state) {'],
        ['a PHP foreach loop', 'foreach ($rows as $row) {'],
    ])('names nothing for a hunk header that sits in %s', (_label, context) => {
        const result = extractModifiedFunctionNames([
            {
                filename: 'src/a.php',
                patch: [
                    `@@ -10,2 +10,3 @@ ${context}`,
                    ' $a = 1;',
                    '+$b = 2;',
                ].join('\n'),
            },
        ]);

        expect(result).toEqual([]);
    });

    it('names the definition a hunk header says the change sits in', () => {
        const result = extractModifiedFunctionNames([
            {
                filename: 'src/billing-card.tsx',
                patch: [
                    '@@ -10,3 +10,4 @@ export const BillingCard = ({ plan }: Props) => {',
                    '     const total = plan.total;',
                    '+    const label = formatTotal(total);',
                    '     return null;',
                ].join('\n'),
            },
        ]);

        expect(result.map((r) => r.name)).toEqual(['BillingCard']);
    });

    it('returns nothing when the patch carries no hunk header', () => {
        expect(
            extractModifiedFunctionNames([
                {
                    filename: 'src/a.ts',
                    patch: 'export function renderInvoice(): void {}',
                },
            ]),
        ).toEqual([]);
    });
});

describe('generateCallGraphGrep', () => {
    const changedFiles = [
        {
            filename: 'src/a.ts',
            patch: ['@@ -1,1 +1,2 @@', '+function renderInvoice() {}'].join(
                '\n',
            ),
        },
    ];

    it('returns an empty string when the sandbox has no exec', async () => {
        expect(await generateCallGraphGrep(commands(), changedFiles)).toBe('');
    });

    it('lists the production callers of a changed function', async () => {
        const exec = jest.fn(async (command: string) => {
            if (command.startsWith('grep -nE')) {
                return {
                    stdout: '1:function renderInvoice() {}\n',
                    stderr: '',
                    exitCode: 0,
                };
            }
            return {
                stdout: './src/b.ts:42:  renderInvoice(order);\n',
                stderr: '',
                exitCode: 0,
            };
        });

        const result = await generateCallGraphGrep(
            commands({ exec }),
            changedFiles,
        );

        expect(result).toBe(
            'Changed functions and their production callers:\n\n' +
                'renderInvoice (src/a.ts:1)\n' +
                '  ← src/b.ts:42  renderInvoice(order);',
        );
    });

    it('returns an empty string when the changed function has no caller', async () => {
        const exec = jest.fn(async (command: string) => {
            if (command.startsWith('grep -nE')) {
                return {
                    stdout: '1:function renderInvoice() {}\n',
                    stderr: '',
                    exitCode: 0,
                };
            }
            return { stdout: '', stderr: '', exitCode: 1 };
        });

        expect(
            await generateCallGraphGrep(commands({ exec }), changedFiles),
        ).toBe('');
    });
});
