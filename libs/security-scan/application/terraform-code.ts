import { Inject, Injectable } from '@nestjs/common';
import { runWithBoundedTimeout } from '@libs/core/workflow/infrastructure/run-with-bounded-timeout';
import { IntegrationConfigKey } from '@libs/core/domain/enums/Integration-config-key.enum';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import type { IacSource } from '../domain/cloud-connection';
import { terraformDeclarations, type Declaration } from './terraform-map';

const MAX_FILES = 150;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;
const READ_TIMEOUT_MS = 60000;

export type TerraformRead = {
    declarations: Declaration[];
    files: number;
    /** Some repository or file could not be read, or the limits cut it. */
    partial: boolean;
};

/**
 * Reads the `resource` blocks of the Terraform the connection names, from
 * each repository's default branch, through the team's own Git
 * integration. Only `.tf` files, never `.tfvars`, state or plans. Returns
 * names, files and lines; the files' text is not kept.
 */
@Injectable()
export class TerraformCode {
    constructor(
        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfig: IIntegrationConfigService,
        private readonly git: CodeManagementService,
    ) {}

    async read(
        team: { organizationId: string; teamId: string },
        iac: IacSource,
    ): Promise<TerraformRead | undefined> {
        if (iac.kind !== 'terraform') return undefined;
        const organizationAndTeamData = {
            organizationId: team.organizationId,
            teamId: team.teamId,
        };
        const deadline = Date.now() + READ_TIMEOUT_MS;
        // The Git clients take no signal: a call that outlives the deadline
        // is left behind, and the read answers partial.
        const inTime = <T>(call: Promise<T>) =>
            runWithBoundedTimeout(
                call,
                Math.max(0, deadline - Date.now()),
                'terraform read',
            );
        const connected =
            (await this.integrationConfig.findIntegrationConfigFormatted<
                { id: string; name: string }[]
            >(IntegrationConfigKey.REPOSITORIES, organizationAndTeamData)) ??
            [];
        const result: TerraformRead = {
            declarations: [],
            files: 0,
            partial: false,
        };
        let budget = MAX_TOTAL_BYTES;
        for (const source of iac.repositories) {
            // A repository taken off the team since the connection was set
            // up is not read.
            const found = connected.find(
                (r) => String(r.id) === String(source.id),
            );
            if (!found) {
                result.partial = true;
                continue;
            }
            const repository = { id: String(found.id), name: found.name };
            try {
                const branch = await inTime(
                    this.git.getDefaultBranch({
                        organizationAndTeamData,
                        repository,
                    }),
                );
                // `./infra` and `infra//` name the same folder git lists
                // as `infra`.
                const folder = source.path
                    ?.split('/')
                    .filter((part) => part && part !== '.')
                    .join('/');
                const listed = await inTime(
                    this.git.getRepositoryAllFiles({
                        organizationAndTeamData,
                        repository,
                        filters: {
                            branch,
                            filePatterns: [
                                folder ? folder + '/**/*.tf' : '**/*.tf',
                            ],
                            maxFiles: MAX_FILES + 1,
                        },
                        throwOnError: true,
                    }),
                );
                const files = listed.filter(
                    (f) =>
                        /\.tf$/.test(f.path) &&
                        (!folder || f.path.startsWith(folder + '/')),
                );
                if (listed.length > MAX_FILES) result.partial = true;
                for (const file of files.slice(0, MAX_FILES)) {
                    if (
                        Date.now() > deadline ||
                        result.files >= MAX_FILES ||
                        file.size > MAX_FILE_BYTES ||
                        file.size > budget
                    ) {
                        result.partial = true;
                        continue;
                    }
                    budget -= file.size;
                    const body = await inTime(
                        this.content(
                            organizationAndTeamData,
                            repository,
                            file.path,
                            branch,
                        ),
                    );
                    if (body === undefined) {
                        result.partial = true;
                        continue;
                    }
                    result.files++;
                    result.declarations.push(
                        ...terraformDeclarations(found.name, file.path, body),
                    );
                }
            } catch {
                result.partial = true;
            }
        }
        return result;
    }

    private async content(
        organizationAndTeamData: { organizationId: string; teamId: string },
        repository: { id: string; name: string },
        filename: string,
        branch: string,
    ) {
        try {
            const response = await this.git.getRepositoryContentFile({
                organizationAndTeamData,
                repository,
                file: { filename },
                pullRequest: { head: { ref: branch }, base: { ref: branch } },
                suppressNotFoundLogs: true,
            });
            const data = response?.data;
            if (typeof data?.content !== 'string') return undefined;
            const text =
                data.encoding === 'base64'
                    ? Buffer.from(data.content, 'base64').toString('utf-8')
                    : data.content;
            return text.length > MAX_FILE_BYTES ? undefined : text;
        } catch {
            return undefined;
        }
    }
}
