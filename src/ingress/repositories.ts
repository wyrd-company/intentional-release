import { IngressFailure } from "./failures.ts";

interface RepositoryRegistration {
  installationId: number;
  repositoryId: number;
  repositoryOwnerId: number;
}

export interface RepositoryRegistrations {
  getByName(name: string): {
    getRegistration(
      repositoryId: number,
    ): Promise<RepositoryRegistration | undefined>;
  };
}

export async function getRepository(
  fetchGitHub: typeof fetch,
  repositoryId: number,
  repositoryOwnerId: number,
): Promise<{ fullName: string; defaultBranch: string } | undefined> {
  const response = await fetchGitHub(
    `https://api.github.com/repositories/${repositoryId}`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "intentional-release",
      },
      redirect: "error",
    },
  );
  if (!response.ok) {
    throw new IngressFailure(
      `GitHub repository metadata returned HTTP ${response.status}`,
    );
  }
  const repository = await response.json<{
    id?: number;
    owner?: { id?: number };
    full_name?: string;
    default_branch?: string;
  }>();
  if (
    !repository ||
    typeof repository.full_name !== "string" ||
    !repository.full_name ||
    typeof repository.default_branch !== "string" ||
    !repository.default_branch
  ) {
    throw new IngressFailure("GitHub repository metadata is incomplete");
  }
  if (
    repository.id !== repositoryId ||
    repository.owner?.id !== repositoryOwnerId
  ) {
    return undefined;
  }

  return {
    fullName: repository.full_name,
    defaultBranch: repository.default_branch,
  };
}
