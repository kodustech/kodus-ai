import { toCsv } from './csv';

const BOM = '\uFEFF';

describe('toCsv', () => {
    it('writes the header and each row as CRLF-terminated records after a BOM', () => {
        expect(
            toCsv(
                ['Name', 'Email'],
                [
                    ['Ada', 'ada@example.com'],
                    ['Grace', 'grace@example.com'],
                ],
            ),
        ).toBe(
            `${BOM}Name,Email\r\nAda,ada@example.com\r\nGrace,grace@example.com\r\n`,
        );
    });

    it('writes only the header when there are no rows', () => {
        expect(toCsv(['Git ID', 'Name'], [])).toBe(`${BOM}Git ID,Name\r\n`);
    });

    it('omits the BOM when asked', () => {
        expect(toCsv(['Name'], [['Ada']], { bom: false })).toBe(
            'Name\r\nAda\r\n',
        );
    });

    it('quotes a value holding a comma so it stays in one column', () => {
        expect(toCsv(['Name', 'Role'], [['Doe, Jane', 'Owner']])).toBe(
            `${BOM}Name,Role\r\n"Doe, Jane",Owner\r\n`,
        );
    });

    it('doubles quotes inside a quoted value', () => {
        expect(toCsv(['Name'], [['Jane "JD" Doe']])).toBe(
            `${BOM}Name\r\n"Jane ""JD"" Doe"\r\n`,
        );
    });

    it('quotes a value holding a line break, LF or CRLF', () => {
        expect(toCsv(['Name'], [['first\nsecond'], ['first\r\nsecond']])).toBe(
            `${BOM}Name\r\n"first\nsecond"\r\n"first\r\nsecond"\r\n`,
        );
    });

    it('neutralizes a text value a spreadsheet would run as a formula', () => {
        const csv = toCsv(
            ['Name'],
            [
                ['=HYPERLINK("http://example.com","x")'],
                ['+1'],
                ['-2+3'],
                ['@SUM(A1)'],
                ['\tlead-tab'],
                ['\rlead-cr'],
            ],
        );

        expect(csv.split('\r\n').slice(1, -1)).toEqual([
            `"'=HYPERLINK(""http://example.com"",""x"")"`,
            `'+1`,
            `'-2+3`,
            `'@SUM(A1)`,
            `'\tlead-tab`,
            `"'\rlead-cr"`,
        ]);
    });

    it('leaves a formula character alone when it is not the first one', () => {
        expect(toCsv(['Name'], [['a=b'], ['x-y'], ['me@example.com']])).toBe(
            `${BOM}Name\r\na=b\r\nx-y\r\nme@example.com\r\n`,
        );
    });

    it('applies the same rules to the header', () => {
        expect(toCsv(['Name, full', '=Role'], [])).toBe(
            `${BOM}"Name, full",'=Role\r\n`,
        );
    });

    it('writes numbers and booleans as they are, and nothing for null or undefined', () => {
        expect(
            toCsv(
                ['Git ID', 'Bot', 'Note', 'Other'],
                [[4242, true, null, undefined]],
            ),
        ).toBe(`${BOM}Git ID,Bot,Note,Other\r\n4242,true,,\r\n`);
    });

    it('keeps a negative number a number, since only text is user-written', () => {
        expect(toCsv(['Delta'], [[-3]])).toBe(`${BOM}Delta\r\n-3\r\n`);
    });

    it('passes git ids of every provider through untouched', () => {
        const ids = [
            '4242',
            '{0f8e6c2a-1b2c-4d5e-8f90-123456789abc}',
            'aad.MDAwMDAwMDAtMDAwMC0wMDAwLTAwMDAtMDAwMDAwMDAwMDAw',
            '0f8e6c2a-1b2c-4d5e-8f90-123456789abc',
        ];

        expect(
            toCsv(
                ['Git ID'],
                ids.map((id) => [id]),
            ),
        ).toBe(`${BOM}Git ID\r\n${ids.join('\r\n')}\r\n`);
    });
});
