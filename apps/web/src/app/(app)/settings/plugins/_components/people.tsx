"use client";

import {
    Card,
    CardContent,
    CardDescription,
    CardHeader,
    CardTitle,
} from "@components/ui/card";
import {
    Table,
    TableBody,
    TableCell,
    TableContainer,
    TableHead,
    TableHeader,
    TableRow,
} from "@components/ui/table";
import {
    usePeople,
    type People as PeopleData,
} from "@services/chat-connections/people";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";

import { AccountCell, SOURCE_NAMES } from "./account-cell";

/** Who each member is in Git and in the chats connected above. */
export function People() {
    const mayRead = usePermission(
        Action.Read,
        ResourceType.OrganizationSettings,
    );
    return mayRead ? <PeopleCard /> : null;
}

function PeopleCard() {
    const { teamId } = useSelectedTeamId();
    const { data, isError } = usePeople(teamId);

    // Nobody to find until a chat is connected.
    if (!isError && !data?.sources.some(({ source }) => source !== "git")) {
        return null;
    }
    return (
        <Card color="lv1">
            <CardHeader>
                <CardTitle>Who is who</CardTitle>
                <CardDescription>
                    So a notification reaches the right person. Most are found
                    automatically; choose the others here.
                </CardDescription>
            </CardHeader>
            <CardContent>
                {data ? (
                    <PeopleTable {...data} teamId={teamId} />
                ) : (
                    <p role="alert" className="text-danger text-sm">
                        Could not load the members. Try again in a moment.
                    </p>
                )}
            </CardContent>
        </Card>
    );
}

function PeopleTable({
    sources,
    people,
    teamId,
}: PeopleData & { teamId: string }) {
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
