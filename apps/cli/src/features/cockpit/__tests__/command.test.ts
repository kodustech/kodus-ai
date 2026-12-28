import { describe, expect, it } from 'vitest';
import { createUsageCommand } from '../../usage/command.js';
import { createCockpitCommand } from '../command.js';

describe('createCockpitCommand', () => {
    it('registers one subcommand per web cockpit tab plus suggestions drill-down', () => {
        const cockpit = createCockpitCommand();

        expect(cockpit.commands.map((command) => command.name())).toEqual([
            'kodus-review',
            'intent',
            'productivity',
            'code-areas',
            'suggestions',
        ]);
        for (const tab of cockpit.commands.slice(0, 4)) {
            expect(tab.options.map((option) => option.long)).toEqual([
                '--from',
                '--to',
                '--repo',
                '--team',
                '--json',
            ]);
        }
        const suggestions = cockpit.commands.find(
            (command) => command.name() === 'suggestions',
        );
        expect(suggestions?.options.map((option) => option.long)).toEqual([
            '--from',
            '--to',
            '--repo',
            '--team',
            '--category',
            '--severity',
            '--status',
            '--rule',
            '--agent',
            '--search',
            '--page',
            '--page-size',
            '--json',
        ]);
    });
});

describe('createUsageCommand', () => {
    it('registers usage tokens with the Token Usage page filters', () => {
        const usage = createUsageCommand();
        const tokens = usage.commands.find(
            (command) => command.name() === 'tokens',
        );

        expect(tokens?.options.map((option) => option.long)).toEqual([
            '--by',
            '--from',
            '--to',
            '--repo',
            '--developer',
            '--pr',
            '--team',
            '--json',
        ]);
    });
});
