"use client";

import { Page } from "@components/ui/page";
import { Skeleton } from "@components/ui/skeleton";
import {
    Table,
    TableBody,
    TableCell,
    TableContainer,
    TableHead,
    TableHeader,
    TableRow,
} from "@components/ui/table";
import { usePeople, type People } from "@services/chat-connections/people";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";

import { AccountCell, SOURCE_NAMES } from "./_components/account-cell";

export default function PeoplePage() {
    const { teamId } = useSelectedTeamId();
    const { data, isError } = usePeople(teamId);

    return (
        <Page.Root>
            <Page.Header>
                <Page.TitleContainer>
                    <Page.Title>People</Page.Title>
                    <Page.Description>
                        Who each member is in Git and in your chat, so a
                        notification reaches the right person. Most are found
                        automatically; choose the others here.
                    </Page.Description>
                </Page.TitleContainer>
            </Page.Header>
            <Page.Content>
                {isError ? (
                    <p role="alert" className="text-danger text-sm">
                        Could not load the members. Try again in a moment.
                    </p>
                ) : data ? (
                    <PeopleTable {...data} teamId={teamId} />
                ) : (
                    <Skeleton className="h-64 w-full" />
                )}
            </Page.Content>
        </Page.Root>
    );
}

function PeopleTable({ sources, people, teamId }: People & { teamId: string }) {
    const unavailable = sources
        .filter((one) => one.unavailable)
        .map(({ source }) => SOURCE_NAMES[source]);
    return (
        <div className="flex flex-col gap-4">
            {unavailable.length > 0 && (
                <p className="text-text-secondary text-sm text-pretty">
                    Could not read everyone in {unavailable.join(" and ")} now,
                    so some people may be missing there.
                </p>
            )}
            <TableContainer>
                <Table>
                    <TableHeader>
                        <TableRow>
                            <TableHead>Member</TableHead>
                            {sources.map(({ source }) => (
                                <TableHead key={source} className="w-60">
                                    {SOURCE_NAMES[source]}
                                </TableHead>
                            ))}
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        {people.map((person) => (
                            <TableRow key={person.userId}>
                                <TableCell>
                                    <div className="flex min-w-0 flex-col">
                                        <span className="text-text-primary text-sm">
                                            {person.name}
                                        </span>
                                        {person.name !== person.email && (
                                            <span className="text-text-secondary text-xs">
                                                {person.email}
                                            </span>
                                        )}
                                    </div>
                                </TableCell>
                                {person.accounts.map((account) => (
                                    <TableCell key={account.source}>
                                        <AccountCell
                                            teamId={teamId}
                                            person={person}
                                            of={account}
                                        />
                                    </TableCell>
                                ))}
                            </TableRow>
                        ))}
                    </TableBody>
                </Table>
            </TableContainer>
        </div>
    );
}
