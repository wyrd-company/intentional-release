// Fields used by the Worker, adapted from the captured deliveries in
// https://github.com/octokit/webhooks/tree/aa80c24a3f55354465b8b1438d33dd5602956d0d/payload-examples/api.github.com
const installation = { id: 957387, account: { id: 21031067 } };
const repository = {
  id: 186853002,
  full_name: "Codertocat/Hello-World",
  owner: { id: installation.account.id },
};
const secondRepository = { id: 186853007, full_name: "Codertocat/Space" };

export const installed = {
  action: "created",
  installation,
  repositories: [{ id: repository.id, full_name: repository.full_name }],
};

export const repositoriesAdded = {
  action: "added",
  installation,
  repositories_added: [secondRepository],
  repositories_removed: [],
};

export const repositoriesRemoved = {
  ...repositoriesAdded,
  action: "removed",
  repositories_added: [],
  repositories_removed: [secondRepository],
};

// The installation.deleted schema allows GitHub to omit repositories.
export const uninstalled = { action: "deleted", installation };

const baseCheckRunAction = {
  action: "requested_action",
  installation: { id: installation.id },
  repository,
  check_run: {
    id: 1494503112,
    head_sha: "5bd5f196a46b8222fb7484f05faba41a73cf34bd",
    name: "Intentional Release",
    external_id: "untrusted",
  },
  sender: { login: "octo-maintainer", id: 2036040, type: "User" },
};

export const approvePressed = {
  ...baseCheckRunAction,
  requested_action: { identifier: "approve" },
};

export const abandonPressed = {
  ...baseCheckRunAction,
  requested_action: { identifier: "abandon" },
};

export const retryPressed = {
  ...baseCheckRunAction,
  requested_action: { identifier: "retry" },
};
