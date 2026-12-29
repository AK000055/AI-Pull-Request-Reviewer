import { Prisma, type PrismaClient } from '@prisma/client';

export type PrismaDbClient = PrismaClient | Prisma.TransactionClient;

export interface UpsertInstallationAndRepoInput {
  installationId: bigint;
  accountLogin: string;
  accountType: string;
  githubRepoId: bigint;
  owner: string;
  name: string;
  fullName: string;
  isPrivate: boolean;
  defaultBranch: string;
}

export interface UpsertedInstallationAndRepo {
  installationDbId: number;
  repositoryId: number;
}

export interface InstallationRecord {
  id: number;
  installationId: bigint;
  accountLogin: string;
  accountType: string;
  status: string;
}

/**
 * Handles persistence for GitHub App installations and repository metadata.
 * Never persists installation access tokens, private keys, or webhook secrets.
 */
export class InstallationRepository {
  /**
   * Atomically upserts installation and repository metadata with P2002 race fallback.
   */
  public async upsertInstallationAndRepository(
    db: PrismaDbClient,
    input: UpsertInstallationAndRepoInput,
  ): Promise<UpsertedInstallationAndRepo> {
    const installation = await this.upsertInstallation(db, input);
    const repository = await this.upsertRepository(db, installation.id, input);

    return {
      installationDbId: installation.id,
      repositoryId: repository.id,
    };
  }

  public async findInstallationByGithubId(
    db: PrismaDbClient,
    installationId: bigint,
  ): Promise<InstallationRecord | null> {
    return db.githubInstallation.findUnique({
      where: { installationId },
      select: {
        id: true,
        installationId: true,
        accountLogin: true,
        accountType: true,
        status: true,
      },
    });
  }

  public async markInstallationStatus(
    db: PrismaDbClient,
    installationId: bigint,
    status: string,
  ): Promise<void> {
    await db.githubInstallation.updateMany({
      where: { installationId },
      data: { status },
    });
  }

  private async upsertInstallation(
    db: PrismaDbClient,
    input: UpsertInstallationAndRepoInput,
  ): Promise<{ id: number }> {
    try {
      return await db.githubInstallation.upsert({
        where: { installationId: input.installationId },
        update: {
          accountLogin: input.accountLogin,
          accountType: input.accountType,
        },
        create: {
          installationId: input.installationId,
          accountLogin: input.accountLogin,
          accountType: input.accountType,
          status: 'active',
        },
        select: { id: true },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const existing = await db.githubInstallation.findUnique({
          where: { installationId: input.installationId },
          select: { id: true },
        });
        if (existing) {
          return existing;
        }
      }
      throw err;
    }
  }

  private async upsertRepository(
    db: PrismaDbClient,
    installationDbId: number,
    input: UpsertInstallationAndRepoInput,
  ): Promise<{ id: number }> {
    try {
      return await db.repository.upsert({
        where: { githubRepoId: input.githubRepoId },
        update: {
          installationDbId,
          owner: input.owner,
          name: input.name,
          fullName: input.fullName,
          isPrivate: input.isPrivate,
          defaultBranch: input.defaultBranch,
        },
        create: {
          githubRepoId: input.githubRepoId,
          installationDbId,
          owner: input.owner,
          name: input.name,
          fullName: input.fullName,
          isPrivate: input.isPrivate,
          defaultBranch: input.defaultBranch,
        },
        select: { id: true },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const existing = await db.repository.findUnique({
          where: { githubRepoId: input.githubRepoId },
          select: { id: true },
        });
        if (existing) {
          return existing;
        }
      }
      throw err;
    }
  }
}
