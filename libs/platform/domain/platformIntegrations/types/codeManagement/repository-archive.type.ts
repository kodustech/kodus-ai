import type { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';

/**
 * The archive of one commit of one repository, for the Kody Runtime source
 * ticket (`libs/runtime/run/source-ticket.ts`): the product downloads it with
 * the org's stored credential, which never leaves the product, and the
 * Runtime worker stages it for the cell. Every Git platform answers through
 * this one shape.
 */
export interface RepositoryArchiveRequest {
    organizationAndTeamData: OrganizationAndTeamData;
    /** The platform's repository id, as the team's repository listing holds it. */
    repository: { id: string; name: string; fullName?: string };
    /** A full 40-hex commit SHA; never a branch or tag the archive could move under. */
    sha: string;
    signal?: AbortSignal;
}

/**
 * `tar.gz`: a gzip tarball with one top-level directory (GitHub, GitLab,
 * Bitbucket, Forgejo). `zip`: a zip with the repository's files, with or
 * without one top-level directory (Azure Repos serves no tarball). The cell
 * reads either by its leading bytes.
 */
export type RepositoryArchiveFormat = 'tar.gz' | 'zip';

export type RepositoryArchiveAnswer =
    | {
          status: 200;
          body: ReadableStream<Uint8Array>;
          contentLength?: number;
          format: RepositoryArchiveFormat;
          /** The connection's API host the archive came from (repositorySourceApiHost). */
          apiHost: string;
      }
    /** Any other status, with its body already discarded: 404 is the commit or repository not there. */
    | { status: number; body?: undefined };

/**
 * Where the forge itself serves one commit's archive with no credential of
 * the connection: a short-lived signed URL (GitHub's codeload redirect), for
 * the Kody Runtime cell to download straight from the forge. `location` is a
 * secret for its few minutes: never logged, stored or put in an error. The
 * caller checks it (host, scheme, commit) before using it. `none`: the
 * connection has no such URL (a self-hosted server, an App installation, a
 * platform that signs none, or the forge did not answer one), with a short
 * reason that carries nothing of the request.
 */
export type RepositoryArchiveLinkAnswer =
    | { kind: 'link'; location: string; apiHost: string }
    | { kind: 'none'; reason: string };
