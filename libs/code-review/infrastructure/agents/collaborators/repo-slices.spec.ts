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

    describe('order: what the change touches comes first', () => {
        // The retriever searches only the first few names, so an unchanged
        // neighbour named above the change must not take the changed
        // definition's place.
        const orderOf = (filename: string, patch: string[]) =>
            extractModifiedFunctionNames([
                { filename, patch: patch.join('\n') },
            ]).map((r) => r.name);

        it('puts a method whose signature changed before the properties above it', () => {
            expect(
                orderOf('Billing/Subscription.cs', [
                    '@@ -7,8 +7,9 @@ public class Subscription',
                    '     public string OwnerName { get; set; } = "";',
                    '     public DateOnly RenewsOn { get; set; }',
                    ' ',
                    '-    public void Renew(int months)',
                    '+    public void Renew(int months, decimal fee)',
                    '     {',
                    '+        if (fee < 0) throw new ArgumentOutOfRangeException(nameof(fee));',
                    '         RenewsOn = RenewsOn.AddMonths(months);',
                    '     }',
                    ' }',
                ]),
            ).toEqual(['Renew', 'Subscription', 'OwnerName', 'RenewsOn']);
        });

        it('puts every definition on an added line before the untouched ones', () => {
            expect(
                orderOf('Billing/Invoice.cs', [
                    '@@ -8,11 +8,13 @@ public class Invoice',
                    '     public DateTime IssuedAt { get; set; }',
                    '     public string Status { get; private set; } = "open";',
                    ' ',
                    '-    public void Cancel(string reason)',
                    '+    public void Cancel(string reason, bool refund)',
                    '     {',
                    '         Status = "cancelled";',
                    '         CancelReason = reason;',
                    '+        RefundRequested = refund;',
                    '     }',
                    ' ',
                    '     public string? CancelReason { get; private set; }',
                    '+    public bool RefundRequested { get; private set; }',
                    ' }',
                ]),
            ).toEqual([
                'Cancel',
                'RefundRequested',
                'Invoice',
                'IssuedAt',
                'Status',
                'CancelReason',
            ]);
        });

        it('puts the method a body edit sits in before the properties above it', () => {
            expect(
                orderOf('Billing/Subscription.cs', [
                    '@@ -7,8 +7,9 @@ public class Subscription',
                    '     public string OwnerName { get; set; } = "";',
                    '     public DateOnly RenewsOn { get; set; }',
                    ' ',
                    '     public void Renew(int months)',
                    '     {',
                    '+        if (months < 1) throw new ArgumentOutOfRangeException(nameof(months));',
                    '         RenewsOn = RenewsOn.AddMonths(months);',
                    '     }',
                ]),
            ).toEqual(['Renew', 'Subscription', 'OwnerName', 'RenewsOn']);
        });

        it('puts the function a body edit sits in before the one above it', () => {
            expect(
                orderOf('src/price.ts', [
                    '@@ -1,6 +1,7 @@',
                    ' export function parsePrice(raw: string) {',
                    '   return Number(raw);',
                    ' }',
                    ' export function formatPrice(value: number) {',
                    "+  if (!Number.isFinite(value)) return '';",
                    '   return value.toFixed(2);',
                    ' }',
                ]),
            ).toEqual(['formatPrice', 'parsePrice']);
        });

        it('puts the method a body edit sits in before the class, in an indented language', () => {
            expect(
                orderOf('app/store.py', [
                    '@@ -1,6 +1,7 @@ class InvoiceStore:',
                    '     def count_rows(self):',
                    '         return len(self.rows)',
                    ' ',
                    '     def total_amount(self):',
                    '+        self.refresh()',
                    '         return sum(r.amount for r in self.rows)',
                ]),
            ).toEqual(['total_amount', 'InvoiceStore', 'count_rows']);
        });

        it('takes a change at top level as sitting in nothing above it', () => {
            expect(
                orderOf('src/price.ts', [
                    '@@ -1,6 +1,7 @@',
                    ' export function parsePrice(raw: string) {',
                    '   return Number(raw);',
                    ' }',
                    ' export function formatPrice(value: number) {',
                    '   return value.toFixed(2);',
                    ' }',
                    "+console.info('prices loaded');",
                ]),
            ).toEqual(['parsePrice', 'formatPrice']);
        });

        it('does not take a closed sibling function as the holder of a change in a later block', () => {
            expect(
                orderOf('src/totals.ts', [
                    '@@ -1,6 +1,7 @@',
                    ' export function outerTotals(rows) {',
                    '   const sumAmounts = () => rows.reduce((a, r) => a + r.amount, 0);',
                    '   if (rows.length > 0) {',
                    '+    rows.sort(byDate);',
                    '   }',
                    '   return sumAmounts();',
                    ' }',
                ]),
            ).toEqual(['outerTotals', 'sumAmounts']);
        });

        it('finds the method a change sits in through an Allman-braced block', () => {
            expect(
                orderOf('Billing/Subscription.cs', [
                    '@@ -7,9 +7,10 @@ public class Subscription',
                    '     public DateOnly RenewsOn { get; set; }',
                    ' ',
                    '     public void Renew(int months)',
                    '     {',
                    '         if (months > 0)',
                    '         {',
                    '+            RenewsOn = RenewsOn.AddMonths(months);',
                    '         }',
                ]),
            ).toEqual(['Renew', 'Subscription', 'RenewsOn']);
        });

        it.each([
            ['a preprocessor directive', ' #if DEBUG', ' #endif'],
            ['a comment divider', ' // ---- totals ----', ' // ----'],
        ])(
            'keeps the method a change sits in when %s sits at column 0 inside it',
            (_label, open, close) => {
                expect(
                    orderOf('Billing/Billing.cs', [
                        '@@ -10,10 +10,10 @@ public class Billing',
                        '     public decimal Total { get; set; }',
                        '     public decimal Taxes { get; set; }',
                        '     public void RenewPlan(int days)',
                        '     {',
                        open,
                        '         log();',
                        close,
                        '-        x = 1;',
                        '+        x = 2;',
                        '     }',
                    ]),
                ).toEqual(['RenewPlan', 'Billing', 'Total', 'Taxes']);
            },
        );

        it('keeps the method a change sits in when a comment sits at column 0 inside it, in an indented language', () => {
            expect(
                orderOf('app/billing.py', [
                    '@@ -1,6 +1,6 @@ class Billing:',
                    '     def total_amount(self):',
                    '         return 1',
                    '     def renew_plan(self, days):',
                    ' # TODO: prorate',
                    '-        x = 1',
                    '+        x = 2',
                ]),
            ).toEqual(['renew_plan', 'Billing', 'total_amount']);
        });

        it('marks the method an edited comment sits in as touched', () => {
            expect(
                orderOf('Billing/Billing.cs', [
                    '@@ -10,8 +10,8 @@ public class Billing',
                    '     public decimal Total { get; set; }',
                    '     public decimal Taxes { get; set; }',
                    '     public void RenewPlan(int days)',
                    '     {',
                    '-        // old note',
                    '+        // new note',
                    '         x = 1;',
                    '     }',
                ]),
            ).toEqual(['RenewPlan', 'Billing', 'Total', 'Taxes']);
        });

        it('marks the function a changed line starting with a dereference sits in as touched', () => {
            expect(
                orderOf('src/counter.rs', [
                    '@@ -1,6 +1,6 @@',
                    ' fn reset_counter(count: &mut u32) {',
                    '     *count = 0;',
                    ' }',
                    ' fn bump_counter(count: &mut u32) {',
                    '-    *count += 1;',
                    '+    *count += 2;',
                    ' }',
                ]),
            ).toEqual(['bump_counter', 'reset_counter']);
        });

        it('does not take a method its closing bracket ended as the holder of a doc comment below it', () => {
            expect(
                orderOf('src/Billing.java', [
                    '@@ -1,12 +1,12 @@ public class Billing',
                    '     public void renewPlan() {',
                    '         x = 1;',
                    '     }',
                    ' ',
                    '     /**',
                    '-     * Old doc.',
                    '+     * New doc.',
                    '      */',
                    '     public void cancelPlan() {',
                    '         y = 1;',
                    '     }',
                ]),
            ).toEqual(['Billing', 'renewPlan', 'cancelPlan']);
        });

        it.each([
            [
                'a `)` alone, with the body brace on its own line',
                'Billing/Billing.cs',
                [
                    '@@ -10,12 +10,12 @@ public class Billing',
                    '     public decimal Total { get; set; }',
                    '     public decimal Taxes { get; set; }',
                    '     public void RenewPlan(',
                    '         int days,',
                    '         int months',
                    '     )',
                    '     {',
                    '-        x = 1;',
                    '+        x = 2;',
                    '     }',
                ],
                ['RenewPlan', 'Billing', 'Total', 'Taxes'],
            ],
            [
                'a `) -> None:` (Black)',
                'app/billing.py',
                [
                    '@@ -1,8 +1,8 @@ class Billing:',
                    '     def total_amount(self):',
                    '         return 1',
                    '     def renew_plan(',
                    '         self, days: int',
                    '     ) -> None:',
                    '-        self.days = 1',
                    '+        self.days = days',
                ],
                ['renew_plan', 'Billing', 'total_amount'],
            ],
        ])(
            'keeps a definition open past the line closing its parameters: %s',
            (_label, filename, patch, expected) => {
                expect(orderOf(filename, patch)).toEqual(expected);
            },
        );

        it.each([
            [
                'a return type after a multi-line parameter list',
                'app/billing.py',
                [
                    '@@ -1,8 +1,8 @@ class Billing:',
                    '     def total_amount(self):',
                    '         return 1',
                    '     def renew_plan(',
                    '         self, days: int',
                    '-    ) -> None:',
                    '+    ) -> int:',
                    '         return days',
                ],
                ['renew_plan', 'Billing', 'total_amount'],
            ],
            [
                'a return type on the line opening the body',
                'src/Billing.php',
                [
                    '@@ -1,10 +1,10 @@ class Billing',
                    '     public function totalAmount(): int',
                    '     {',
                    '         return 1;',
                    '     }',
                    '     public function renewPlan(',
                    '         int $days,',
                    '-    ): void {',
                    '+    ): int {',
                    '         return $days;',
                ],
                ['renewPlan', 'Billing', 'totalAmount'],
            ],
            [
                'the dependencies closing a callback',
                'src/invoice-form.tsx',
                [
                    '@@ -1,8 +1,8 @@ export const InvoiceForm = () => {',
                    '   const formatTotal = useCallback(() => {',
                    '     return 1;',
                    '   }, []);',
                    '   const handleSubmit = useCallback(() => {',
                    '     submit(values);',
                    '-  }, []);',
                    '+  }, [values]);',
                ],
                ['handleSubmit', 'InvoiceForm', 'formatTotal'],
            ],
        ])(
            'marks the definition whose closing line changed: %s',
            (_label, filename, patch, expected) => {
                expect(orderOf(filename, patch)).toEqual(expected);
            },
        );

        it('looks a removed line up among the lines of the old file', () => {
            // The removed `def` held its removed body; the new file never had
            // it, so the hunk header must not take its place.
            expect(
                orderOf('app/render.py', [
                    '@@ -120,10 +120,11 @@ class DispatchingLoader(BaseLoader):',
                    '         return list(result)',
                    ' ',
                    ' ',
                    '-def render_old(app, template):',
                    '-    app.update_context(template)',
                    '+def render_page(ctx, template):',
                    '+    ctx.app.update_context(template)',
                    '+    return template',
                    ' ',
                    ' ',
                    ' def stream_page(app):',
                    '-    return app.stream()',
                    '+    return app.stream(buffered=True)',
                ]),
            ).toEqual(['render_page', 'stream_page', 'DispatchingLoader']);
        });

        it.each([
            [
                'a one-line definition above it',
                'src/credits.ts',
                [
                    '@@ -1,9 +1,9 @@',
                    ' export const SETTLE_MS = 2000;',
                    ' /**',
                    '- * Old note.',
                    '+ * New note.',
                    '  */',
                    ' export const OVERLAP_MS = 9000;',
                    ' export function sweepCredits() {',
                    '-  return 1;',
                    '+  return 2;',
                    ' }',
                ],
                ['sweepCredits', 'SETTLE_MS', 'OVERLAP_MS'],
            ],
            [
                'the function the hunk header names',
                'src/limits.ts',
                [
                    '@@ -87,9 +87,9 @@ function withoutNil(options) {',
                    '  * Adds the default limits.',
                    '- * Old note.',
                    '+ * New note.',
                    '  */',
                    ' export function applyLimits(options) {',
                    '-  return options;',
                    '+  return { ...options };',
                    ' }',
                ],
                ['applyLimits', 'withoutNil'],
            ],
        ])(
            'does not take %s as the holder of a doc comment at top level',
            (_label, filename, patch, expected) => {
                expect(orderOf(filename, patch)).toEqual(expected);
            },
        );

        it.each([
            [
                'an annotation added to a method',
                'src/Billing.java',
                [
                    '@@ -1,9 +1,10 @@ public class Billing {',
                    '     public int totalAmount() {',
                    '         return 1;',
                    '     }',
                    '     @Override',
                    '+    @Transactional',
                    '     public void renewPlan(int days) {',
                    '         x = days;',
                    '     }',
                ],
                ['renewPlan', 'Billing', 'totalAmount'],
            ],
            [
                'an attribute removed from a property',
                'Billing/Checkout.cs',
                [
                    '@@ -1,8 +1,7 @@ public class Checkout',
                    '     [Required]',
                    '     public string? ZipCode { get; set; }',
                    '-    [Required]',
                    '     public string? CardNumber { get; set; }',
                    '     public string? CardHolder { get; set; }',
                ],
                ['CardNumber', 'Checkout', 'ZipCode', 'CardHolder'],
            ],
            [
                'the arguments of a decorator spanning lines',
                'tests/test_billing.py',
                [
                    '@@ -1,10 +1,10 @@ class TestBilling:',
                    '     def test_total_amount(self):',
                    '         assert 1',
                    '     @pytest.mark.parametrize(',
                    '         "days",',
                    '-        [1, 2],',
                    '+        [1, 2, 3],',
                    '     )',
                    '     def test_renew_plan(self, days):',
                    '         assert days',
                ],
                ['test_renew_plan', 'TestBilling', 'test_total_amount'],
            ],
            [
                'the object of a class decorator',
                'src/invoice-list.component.ts',
                [
                    '@@ -1,9 +1,9 @@',
                    ' export const LIST_SIZE = 10;',
                    ' @Component({',
                    '-  selector: "app-old",',
                    '+  selector: "app-new",',
                    ' })',
                    ' export class InvoiceList {',
                    '   render() {}',
                    ' }',
                ],
                ['InvoiceList', 'LIST_SIZE'],
            ],
            [
                'a decorated property on one line, which is not an annotation of the method below',
                'src/invoice-form.ts',
                [
                    '@@ -1,6 +1,6 @@ export class InvoiceForm {',
                    '   @Input() invoiceId: string;',
                    '-  @Input() customerName: string;',
                    '+  @Input() customerName = "";',
                    '   submitForm() {',
                    '   }',
                ],
                ['InvoiceForm', 'submitForm'],
            ],
        ])(
            'gives a changed annotation to the definition below it: %s',
            (_label, filename, patch, expected) => {
                expect(orderOf(filename, patch)).toEqual(expected);
            },
        );

        it.each([
            [
                'a method-level `rescue`',
                'app/billing.rb',
                [
                    '@@ -1,10 +1,10 @@ class Billing',
                    '   def total_amount',
                    '     1',
                    '   end',
                    '   def renew_plan(days)',
                    '     charge(days)',
                    '   rescue StandardError => e',
                    '-    log(e)',
                    '+    report(e)',
                    '   end',
                ],
                ['renew_plan', 'Billing', 'total_amount'],
            ],
            [
                'a `where` clause',
                'src/billing.rs',
                [
                    '@@ -1,12 +1,12 @@ impl Billing {',
                    '     fn total_amount(&self) -> u32 {',
                    '         1',
                    '     }',
                    '     fn renew_plan<T>(&self, days: T) -> u32',
                    '     where',
                    '         T: Into<u32>,',
                    '     {',
                    '-        days.into()',
                    '+        days.into() + 1',
                    '     }',
                ],
                ['renew_plan', 'total_amount'],
            ],
            [
                'a label at column 0',
                'billing/plan.go',
                [
                    '@@ -1,12 +1,12 @@',
                    ' func TotalAmount() int {',
                    ' \treturn 1',
                    ' }',
                    ' func RenewPlan(days int) {',
                    ' outer:',
                    ' \tfor i := 0; i < days; i++ {',
                    '-\t\tx = 1',
                    '+\t\tx = 2',
                    ' \t\tbreak outer',
                    ' \t}',
                    ' }',
                ],
                ['RenewPlan', 'TotalAmount'],
            ],
        ])(
            'keeps a definition open past a line that continues its block: %s',
            (_label, filename, patch, expected) => {
                expect(orderOf(filename, patch)).toEqual(expected);
            },
        );

        it('closes a definition at a `try:` at its indentation', () => {
            expect(
                orderOf('app/config.py', [
                    '@@ -10,13 +10,13 @@',
                    ' def load_config(path):',
                    '     return read(path)',
                    ' ',
                    ' ',
                    ' try:',
                    '-    import yaml',
                    '+    import ruamel.yaml as yaml',
                    ' except ImportError:',
                    '     yaml = None',
                    ' ',
                    ' ',
                    ' def dump_config(data):',
                    '-    return yaml.dump(data)',
                    '+    return yaml.safe_dump(data)',
                ]),
            ).toEqual(['dump_config', 'load_config']);
        });

        it('marks the function an added nested definition sits in as touched', () => {
            expect(
                orderOf('src/invoices.ts', [
                    '@@ -1,6 +1,7 @@',
                    ' export function parseInvoice(raw) {',
                    '   return JSON.parse(raw);',
                    ' }',
                    ' export function loadInvoices(rows) {',
                    '+  const formatRow = (row) => row.id;',
                    '   return rows.map(formatRow);',
                    ' }',
                ]),
            ).toEqual(['formatRow', 'loadInvoices', 'parseInvoice']);
        });

        it('reads a large hunk in one pass, not once per changed line', () => {
            // 10,000 named siblings above 10,000 changed lines: walking back
            // from every changed line would test each sibling every time.
            const pad = (i: number) => String(i).padStart(5, '0');
            const siblings = Array.from(
                { length: 10_000 },
                (_, i) => `     def row_${pad(i)}(self): return ${i}`,
            );
            const changes = Array.from(
                { length: 10_000 },
                (_, i) => `+    total_${pad(i)} = ${i}`,
            );
            const started = Date.now();

            const names = orderOf('app/generated.py', [
                '@@ -1,10000 +1,20000 @@ class GeneratedRows:',
                ...siblings,
                ...changes,
            ]);

            expect(names.slice(0, 2)).toEqual(['GeneratedRows', 'row_00000']);
            expect(names).toHaveLength(10_001);
            expect(Date.now() - started).toBeLessThan(3000);
        });

        it('puts the function a later hunk header holds before an untouched one in an earlier hunk', () => {
            expect(
                orderOf('src/price.ts', [
                    '@@ -1,3 +1,4 @@',
                    "+import { round } from './round';",
                    ' export function parsePrice(raw: string) {',
                    '   return Number(raw);',
                    ' }',
                    '@@ -20,2 +21,3 @@ export function formatPrice(value: number) {',
                    '   const rounded = round(value);',
                    "+  if (!Number.isFinite(rounded)) return '';",
                    '   return rounded.toFixed(2);',
                ]),
            ).toEqual(['formatPrice', 'parsePrice']);
        });

        it('keeps a method whose def sits in the hunk before the change', () => {
            // Ruby: git's hunk header names `module Sidekiq`, the method's
            // `def` is the last line of the previous hunk. `label` is an
            // untouched method whose line comes before `record_time`.
            expect(
                orderOf('lib/sidekiq/metrics/shared.rb', [
                    '@@ -66,10 +66,11 @@ module Sidekiq',
                    '       def label(idx)',
                    '         @label = idx',
                    '       end',
                    ' ',
                    '       def initialize(klass)',
                    '         @klass = klass',
                    '-        @buckets = Array.new(BUCKET_INTERVALS.size) { Counter.new }',
                    '+        @lock = Mutex.new',
                    '+        @buckets = Array.new(BUCKET_INTERVALS.size, 0)',
                    '       end',
                    ' ',
                    '       def record_time(ms)',
                    '@@ -81,7 +82,7 @@ module Sidekiq',
                    '           break idx if ms < BUCKET_INTERVALS[idx]',
                    '         end',
                    ' ',
                    '-        @buckets[index_to_use].increment',
                    '+        @lock.synchronize { @buckets[index_to_use] += 1 }',
                    '       end',
                    ' ',
                    '       def fetch(conn, now = Time.now)',
                ]),
            ).toEqual(['initialize', 'record_time', 'label', 'fetch']);
        });

        it('keeps a method whose def sits in the hunk before its second changed body block', () => {
            // Python: the second hunk's header says `class Blueprint(Scaffold)`.
            // app_template_global's def is in a hunk of its own, and the body
            // edit below it belongs to that method, not to the class.
            expect(
                orderOf('src/flask/sansio/blueprints.py', [
                    '@@ -476,8 +486,8 @@ class Blueprint(Scaffold):',
                    ' ',
                    '     @setupmethod',
                    '     def app_template_test(',
                    '-        self, name: str | None = None',
                    '-    ) -> t.Callable[[T_template_test], T_template_test]:',
                    '+        self, name: t.Callable[..., t.Any] | str | None = None',
                    '+    ) -> t.Callable[[T_template_test], T_template_test] | T_template_filter:',
                    '         """Register a template test, available in any template rendered by the',
                    '         application. Equivalent to :meth:`.Flask.template_test`.',
                    ' ',
                    '@@ -487,6 +497,16 @@ class Blueprint(Scaffold):',
                    '                      function name will be used.',
                    '         """',
                    ' ',
                    '+        if callable(name):',
                    '+            # If name is callable, it is the function to register.',
                    '+            # This is a shortcut for the common case of',
                    '+            # @bp.add_template_test',
                    '+            # def func():',
                    '+',
                    '+            func = name',
                    '+            self.add_app_template_test(func)',
                    '+            return func',
                    '+',
                    '         def decorator(f: T_template_test) -> T_template_test:',
                    '             self.add_app_template_test(f, name=name)',
                    '             return f',
                    '@@ -514,8 +534,8 @@ class Blueprint(Scaffold):',
                    ' ',
                    '     @setupmethod',
                    '     def app_template_global(',
                    '-        self, name: str | None = None',
                    '-    ) -> t.Callable[[T_template_global], T_template_global]:',
                    '+        self, name: t.Callable[..., t.Any] | str | None = None',
                    '+    ) -> t.Callable[[T_template_global], T_template_global] | T_template_filter:',
                    '         """Register a template global, available in any template rendered by the',
                    '         application. Equivalent to :meth:`.Flask.template_global`.',
                    ' ',
                    '@@ -524,6 +544,15 @@ class Blueprint(Scaffold):',
                    '         :param name: the optional name of the global, otherwise the',
                    '                      function name will be used.',
                    '         """',
                    '+        if callable(name):',
                    '+            # If name is callable, it is the function to register.',
                    '+            # This is a shortcut for the common case of',
                    '+            # @bp.add_template_global',
                    '+            # def func():',
                    '+',
                    '+            func = name',
                    '+            self.add_app_template_global(func)',
                    '+            return func',
                    ' ',
                    '         def decorator(f: T_template_global) -> T_template_global:',
                    '             self.add_app_template_global(f, name=name)',
                ]),
            ).toEqual([
                'app_template_test',
                'app_template_global',
                'Blueprint',
                'decorator',
            ]);
        });

        it('keeps the function a hunk header names over a def carried from the previous hunk', () => {
            // GitHub-style header names the function around the hunk; that is
            // more precise than a def carried from the hunk above.
            expect(
                orderOf('src/app.py', [
                    '@@ -1,5 +1,5 @@ class Service:',
                    '     def first(self):',
                    '-        return 1',
                    '+        return 2',
                    ' ',
                    '     def second(self):',
                    '@@ -30,3 +30,3 @@ def second(self):',
                    '         value = compute()',
                    '-        return value',
                    '+        return value + 1',
                ]),
            ).toEqual(['first', 'second', 'Service']);
        });

        it('drops a closing bracket carried from the previous hunk', () => {
            // The `}` ended the earlier function; it must not shield the
            // later hunk from its header's function.
            expect(
                orderOf('src/price.ts', [
                    '@@ -1,3 +1,4 @@',
                    ' export function parsePrice(raw: string) {',
                    '   return 1;',
                    ' }',
                    '@@ -20,2 +21,3 @@ export function formatPrice(value: number) {',
                    '   const rounded = round(value);',
                    '+  return rounded.toFixed(2);',
                ]),
            ).toEqual(['formatPrice', 'parsePrice']);
        });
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
