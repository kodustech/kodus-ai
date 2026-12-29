/** @jest-environment jsdom */
import * as React from 'react';
import { render, screen } from '@testing-library/react';
import { RightSidebar } from '../../../apps/web/src/app/(app)/pull-requests/[repositoryId]/[prNumber]/_components/try-port/RightSidebar';

// #2671 QA round 3: an opened PR-level row unfolds its text, which opens with
// the cited `path:line`. A path with no hyphen or space has nowhere to wrap,
// so the card clipped it and the line number was unreadable (measured in a
// browser at the 300px rail: 619px of text in a 270px box).
it('lets an opened PR-level row break a long cited path', () => {
    const message =
        '`qa2671/Telemetry/SessionTelemetryClientInstrumentationBootstrapper.cs:19` — the token reaches telemetry';
    render(
        <RightSidebar
            isCompleted
            activeIssueId="i1"
            onJumpToIssue={() => {}}
            issues={[
                {
                    id: 'i1',
                    file: '',
                    line: 0,
                    severity: 'high',
                    category: 'security',
                    message,
                },
            ]}
        />,
    );

    const text = screen.getByText(message);
    expect(text.className).toContain('whitespace-pre-wrap');
    expect(text.className).toContain('wrap-anywhere');
});
