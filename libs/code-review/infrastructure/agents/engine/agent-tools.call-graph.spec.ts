import { buildAgentTools } from './agent-tools.factory';
import type { RemoteCommands } from '@libs/code-review/infrastructure/adapters/services/collectCrossFileContexts.service';

function makeRemoteCommands(): RemoteCommands {
    return {
        read: async () => '',
        listDir: async () => '',
        grep: async () => '',
        exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
    };
}

const XML_CALL_GRAPH = `<CallGraph>
  <ChangedFunction name="updateProfile" file="src/profile/service.ts" lines="12-28" tested="false" status="modified">
    <Callers count="1">
      <Caller name="handleUpdate" file="src/profile/controller.ts" line="47" confidence="0.95" tier="receiver" />
    </Callers>
    <Callees count="1">
      <Callee name="saveProfile" file="src/profile/repository.ts" signature="saveProfile(profile: Profile): Promise&lt;void&gt;" confidence="0.85" tier="same" />
    </Callees>
  </ChangedFunction>
</CallGraph>`;

describe('buildAgentTools call graph lookup', () => {
    it('exposes callers and callees from the XML graph emitted in production', async () => {
        const tools = buildAgentTools(
            makeRemoteCommands(),
            undefined,
            undefined,
            undefined,
            undefined,
            XML_CALL_GRAPH,
        );

        expect(tools.getCallers).toBeDefined();

        const result = await tools.getCallers.execute({
            functionName: 'updateProfile',
        });

        expect(result).toContain('updateProfile (src/profile/service.ts)');
        expect(result).toContain(
            '← handleUpdate (src/profile/controller.ts:47, confidence 0.95)',
        );
        expect(result).toContain(
            '→ saveProfile (src/profile/repository.ts, confidence 0.85)',
        );
    });

    it('keeps the legacy text graph available during the XML migration', async () => {
        const tools = buildAgentTools(
            makeRemoteCommands(),
            undefined,
            undefined,
            undefined,
            undefined,
            [
                'Changed functions:',
                'updateProfile (src/profile/service.ts)',
                '  ← handleUpdate (src/profile/controller.ts:47)',
                '  → saveProfile (src/profile/repository.ts)',
            ].join('\n'),
        );

        const result = await tools.getCallers.execute({
            functionName: 'updateProfile',
        });

        expect(result).toContain(
            '← handleUpdate (src/profile/controller.ts:47)',
        );
        expect(result).toContain('→ saveProfile (src/profile/repository.ts)');
    });
    it('keeps ambiguous callers, written as an open tag with alternatives', async () => {
        const tools = buildAgentTools(
            makeRemoteCommands(),
            undefined,
            undefined,
            undefined,
            undefined,
            `<CallGraph>
  <ChangedFunction name="save" file="src/store.ts" lines="3-9" tested="false" status="modified">
    <Callers count="2" untestedCount="2">
      <Caller name="persist" file="src/a.ts" line="4" confidence="0.20" tier="fuzzy">
        <Alternatives>
          <Alt>src/b.ts::save</Alt>
        </Alternatives>
      </Caller>
      <Caller name="flush" file="src/c.ts" line="8" confidence="0.90" tier="receiver" />
    </Callers>
  </ChangedFunction>
</CallGraph>`,
        );

        const result = await tools.getCallers.execute({ functionName: 'save' });

        expect(result).toContain(
            '← persist (src/a.ts:4, confidence 0.20, ambiguous: could also be src/b.ts::save)',
        );
        expect(result).toContain('← flush (src/c.ts:8, confidence 0.90)');
        expect(result).not.toContain('no callers/callees recorded');
    });

    it('says how many callers and callees the graph left out', async () => {
        const tools = buildAgentTools(
            makeRemoteCommands(),
            undefined,
            undefined,
            undefined,
            undefined,
            `<CallGraph>
  <ChangedFunction name="handle" file="src/handler.ts" lines="1-5" tested="true" status="modified">
    <Callers count="40" untestedCount="3">
      <Caller name="route" file="src/router.ts" line="12" confidence="0.95" tier="receiver" />
      <!-- +39 callers in 17 files -->
    </Callers>
    <Callees count="9">
      <Callee name="parse" file="src/parse.ts" signature="parse()" confidence="0.90" tier="import" />
      <!-- +8 callees -->
    </Callees>
  </ChangedFunction>
</CallGraph>`,
        );

        const result = await tools.getCallers.execute({
            functionName: 'handle',
        });

        expect(result).toContain(
            '(+39 more callers in 17 files not listed; 1 of 40 shown)',
        );
        expect(result).toContain('(+8 more callees not listed; 1 of 9 shown)');
    });
    it('puts the exact match first and says how many more matched', async () => {
        const fn = (name: string, caller: string) =>
            `  <ChangedFunction name="${name}" file="src/user-repo.ts" lines="1-5" tested="false" status="modified">
    <Callers count="1">
      <Caller name="${caller}" file="src/${caller}.ts" line="3" confidence="0.90" tier="receiver" />
    </Callers>
  </ChangedFunction>`;
        // The graph's risk order puts the longer names ahead of `get`.
        const graph = `<CallGraph>
${fn('UserRepo.getAll', 'listUsers')}
${fn('UserRepo.getById', 'showUser')}
${fn('UserRepo.getByEmail', 'login')}
${fn('UserRepo.get', 'loadSession')}
</CallGraph>`;
        const tools = buildAgentTools(
            makeRemoteCommands(),
            undefined,
            undefined,
            undefined,
            undefined,
            graph,
        );

        for (const functionName of ['get', 'UserRepo.get']) {
            const result = await tools.getCallers.execute({ functionName });
            expect(result.indexOf('UserRepo.get (src/user-repo.ts)')).toBe(0);
            expect(result).toContain('loadSession (src/loadSession.ts:3');
            expect(result).toContain(
                '(+1 more matches: UserRepo.getByEmail (src/user-repo.ts); ask with the name and file as listed, e.g. "UserRepo.getByEmail (src/user-repo.ts)")',
            );
        }
    });
    it('reaches a same-named function past the first three by its name and file', async () => {
        const route = (dir: string) =>
            `  <ChangedFunction name="GET" file="app/api/${dir}/route.ts" lines="1-5" tested="false" status="modified">
    <Callers count="1">
      <Caller name="load${dir}" file="app/${dir}/page.tsx" line="3" confidence="0.90" tier="import" />
    </Callers>
  </ChangedFunction>`;
        const tools = buildAgentTools(
            makeRemoteCommands(),
            undefined,
            undefined,
            undefined,
            undefined,
            `<CallGraph>
${['users', 'orders', 'billing', 'teams'].map(route).join('\n')}
</CallGraph>`,
        );

        const first = await tools.getCallers.execute({ functionName: 'GET' });
        expect(first).toContain(
            '(+1 more matches: GET (app/api/teams/route.ts); ask with the name and file as listed, e.g. "GET (app/api/teams/route.ts)")',
        );
        expect(first).not.toContain('loadteams');

        const teams = await tools.getCallers.execute({
            functionName: 'GET (app/api/teams/route.ts)',
        });
        expect(teams.indexOf('GET (app/api/teams/route.ts)')).toBe(0);
        expect(teams).toContain('loadteams (app/teams/page.tsx:3');
        expect(teams).not.toContain('loadusers');
    });
});
