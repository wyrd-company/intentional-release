import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import {
  actionsRenderedFor,
  intentionalAnswers,
  scratch,
  validator,
} from "./fixtures/release-chain/render.mjs";

// Runs the stage action the release chain template renders into
// .github/actions/intentional-release against a fake GitHub API, as a
// workflow run would.

// The stage action imports service.mjs, so it runs from a rendered
// repository.
const { stage } = await import(
  pathToFileURL(join(actionsRenderedFor(intentionalAnswers), "stage/index.mjs"))
);
const validateStagedFiles = validator("staged-files");
const assetBasename = /^[^/\\\s]+$/;
const validateBuildResult = (value) => {
  validateStagedFiles(value);
  for (const [target, entry] of Object.entries(value.targets)) {
    assert.ok(
      entry.files.length >= 1,
      `staged target ${target} must list at least one file`,
    );
    for (const file of entry.files) {
      assert.match(
        file.name,
        assetBasename,
        `staged file name ${file.name} must be an asset basename`,
      );
      assert.notEqual(file.name, ".");
      assert.notEqual(file.name, "..");
    }
  }
};

// A server whose handler a test replaces, listening on a loopback port.
const serve = async () => {
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () =>
      server.handle(request, Buffer.concat(chunks), response),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  server.url = `http://127.0.0.1:${server.address().port}`;
  return server;
};

const json = (response, status, body, headers = {}) => {
  response.writeHead(status, {
    "Content-Type": "application/json",
    ...headers,
  });
  response.end(body === undefined ? "" : JSON.stringify(body));
};

// GitHub's REST API for one repository's releases and their assets.
const github = await serve();
after(() => github.close());
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
let state;
const resetGitHub = (releases = []) => {
  state = { releases, assets: [], next: 100, uploads: 0, deletes: 0 };
};
const assetJson = ({ bytes, ...asset }) => asset;
const newId = () => {
  state.next += 1;
  return state.next;
};
const routes = [
  [
    "GET",
    /^\/repos\/o\/r\/releases$/,
    ({ paged }) => [200, paged(state.releases)],
  ],
  [
    "POST",
    /^\/repos\/o\/r\/releases$/,
    ({ body }) => {
      const id = newId();
      const release = {
        id,
        ...JSON.parse(body.toString("utf8")),
        html_url: `https://github.com/o/r/releases/${id}`,
        upload_url: `${github.url}/uploads/repos/o/r/releases/${id}/assets{?name,label}`,
      };
      state.releases.push(release);
      return [201, release];
    },
  ],
  [
    "GET",
    /^\/repos\/o\/r\/releases\/(\d+)\/assets$/,
    ({ paged, id }) => [
      200,
      paged(
        state.assets.filter((asset) => asset.release === id).map(assetJson),
      ),
    ],
  ],
  [
    "DELETE",
    /^\/repos\/o\/r\/releases\/assets\/(\d+)$/,
    ({ id }) => {
      state.deletes += 1;
      state.assets = state.assets.filter((asset) => asset.id !== id);
      return [204];
    },
  ],
  [
    "GET",
    /^\/repos\/o\/r\/releases\/assets\/(\d+)$/,
    ({ id }) => [200, state.assets.find((asset) => asset.id === id).bytes],
  ],
  [
    "POST",
    /^\/uploads\/repos\/o\/r\/releases\/(\d+)\/assets$/,
    ({ id: release, url, body }) => {
      state.uploads += 1;
      const id = newId();
      const name = url.searchParams.get("name");
      state.assets.push({
        id,
        release,
        name,
        state: "uploaded",
        digest: state.noDigest ? null : `sha256:${sha256(body)}`,
        url: `${github.url}/repos/o/r/releases/assets/${id}`,
        bytes: body,
      });
      return [201, { id, name }];
    },
  ],
];
github.handle = (request, body, response) => {
  const url = new URL(request.url, github.url);
  const page = Number(url.searchParams.get("page") ?? "1");
  const perPage = Number(url.searchParams.get("per_page") ?? "30");
  const paged = (items) => items.slice((page - 1) * perPage, page * perPage);
  for (const [method, pattern, handle] of routes) {
    const match = url.pathname.match(pattern);
    if (request.method !== method || !match) continue;
    const [status, answer] = handle({
      url,
      body,
      paged,
      id: Number(match[1]),
    });
    if (Buffer.isBuffer(answer)) {
      response.writeHead(status, {
        "Content-Type": "application/octet-stream",
      });
      response.end(answer);
    } else if (status === 204) {
      response.writeHead(204);
      response.end();
    } else {
      json(response, status, answer);
    }
    return;
  }
  json(response, 404, {
    message: `no route for ${request.method} ${url.pathname}`,
  });
};

const stagingFolder = (files) => {
  const directory = mkdtempSync(join(scratch, "staged-"));
  for (const [path, content] of Object.entries(files)) {
    const [target] = path.split("/");
    mkdirSync(join(directory, target), { recursive: true });
    writeFileSync(join(directory, path), content);
  }
  return directory;
};

const stageInto = (directory, options = {}) =>
  stage({
    release: "1.0.0",
    directory,
    notes: "### Features\n\n- A feature.\n",
    api: github.url,
    token: "github-token",
    repository: "o/r",
    wait: async () => {},
    ...options,
  });

describe("stage action", () => {
  let files;
  before(() => {
    files = {
      "github-release/app-linux-x86_64.tar.gz": "linux binary",
      "github-release/SHA256SUMS": "sums",
      "npm/example-app-1.0.0.tgz": "npm tarball",
      "crates-io/app-1.0.0.crate": "crate",
      "homebrew/app.rb": "formula",
    };
  });

  test("creates the draft GitHub Release and stages each target's files on it", async () => {
    resetGitHub();
    const draftUrls = [];
    const result = await stageInto(stagingFolder(files), {
      onDraft: (url) => draftUrls.push(url),
    });
    assert.deepEqual(draftUrls, ["https://github.com/o/r/releases/101"]);
    validateBuildResult(result);
    assert.deepEqual(result, {
      targets: {
        "crates-io": {
          files: [{ name: "app-1.0.0.crate", sha256: sha256("crate") }],
        },
        "github-release": {
          files: [
            { name: "SHA256SUMS", sha256: sha256("sums") },
            {
              name: "app-linux-x86_64.tar.gz",
              sha256: sha256("linux binary"),
            },
          ],
        },
        homebrew: { files: [{ name: "app.rb", sha256: sha256("formula") }] },
        npm: {
          files: [
            { name: "example-app-1.0.0.tgz", sha256: sha256("npm tarball") },
          ],
        },
      },
    });
    assert.equal(state.releases.length, 1);
    const [draft] = state.releases;
    assert.equal(draft.tag_name, "1.0.0");
    assert.equal(draft.draft, true);
    assert.equal(draft.body, "### Features\n\n- A feature.\n");
    assert.equal(state.uploads, 5);
  });

  test("a second run keeps the files the draft already holds", async () => {
    resetGitHub();
    const directory = stagingFolder(files);
    const first = await stageInto(directory);
    const second = await stageInto(directory);
    assert.deepEqual(second, first);
    assert.equal(state.releases.length, 1);
    assert.equal(state.uploads, 5);
  });

  test("replaces a file the draft holds with other bytes", async () => {
    resetGitHub();
    await stageInto(stagingFolder(files));
    const rebuilt = {
      ...files,
      "npm/example-app-1.0.0.tgz": "rebuilt tarball",
    };
    const result = await stageInto(stagingFolder(rebuilt));
    assert.deepEqual(result.targets.npm.files, [
      { name: "example-app-1.0.0.tgz", sha256: sha256("rebuilt tarball") },
    ]);
    assert.equal(state.uploads, 6);
    assert.equal(state.deletes, 1);
  });

  test("refuses to report built while the draft holds a file it does not stage", async () => {
    resetGitHub();
    await stageInto(
      stagingFolder({
        "github-release/app.tar.gz": "app",
        "github-release/old-app.tar.gz": "old app",
      }),
    );
    const uploads = state.uploads;
    await assert.rejects(
      stageInto(stagingFolder({ "github-release/app.tar.gz": "app" })),
      /The draft GitHub Release for 1\.0\.0 holds old-app\.tar\.gz, which this run does not stage/,
    );
    assert.equal(state.uploads, uploads);
    assert.equal(state.deletes, 0);
    assert.deepEqual(state.assets.map(({ name }) => name).sort(), [
      "app.tar.gz",
      "old-app.tar.gz",
    ]);
  });

  test("reads a file back when GitHub records no digest for it", async () => {
    resetGitHub();
    state.noDigest = true;
    const result = await stageInto(stagingFolder(files));
    validateBuildResult(result);
    assert.equal(result.targets.homebrew.files[0].sha256, sha256("formula"));
  });

  test("refuses to stage on a published GitHub Release", async () => {
    resetGitHub([{ id: 1, tag_name: "1.0.0", draft: false }]);
    await assert.rejects(stageInto(stagingFolder(files)), /already published/);
    assert.equal(state.uploads, 0);
  });

  test("refuses when two drafts name the release", async () => {
    resetGitHub([
      { id: 1, tag_name: "1.0.0", draft: true },
      { id: 2, tag_name: "1.0.0", draft: true },
    ]);
    await assert.rejects(
      stageInto(stagingFolder(files)),
      /2 draft GitHub Releases/,
    );
    assert.equal(state.uploads, 0);
  });

  test("refuses a file name staged for two targets, before calling GitHub", async () => {
    resetGitHub();
    await assert.rejects(
      stageInto(
        stagingFolder({ "npm/app.tgz": "a", "github-release/app.tgz": "b" }),
      ),
      /app\.tgz is staged for both github-release and npm/,
    );
    assert.equal(state.releases.length, 0);
  });

  test("refuses a target with nothing built for it", async () => {
    resetGitHub();
    const directory = stagingFolder(files);
    mkdirSync(join(directory, "pypi"));
    await assert.rejects(
      stageInto(directory),
      /Nothing was built for the publish target pypi/,
    );
    rmSync(directory, { recursive: true });
  });

  test("validator rejects empty target file lists and non-basename staged asset names", () => {
    assert.throws(
      () => validateBuildResult({ targets: { npm: { files: [] } } }),
      /must list at least one file/,
    );
    assert.throws(
      () =>
        validateBuildResult({
          targets: {
            npm: {
              files: [{ name: "subdir/app.tgz", sha256: sha256("x") }],
            },
          },
        }),
      /must be an asset basename/,
    );
    assert.throws(() =>
      validateBuildResult({
        targets: {
          npm: {
            files: [{ name: "..", sha256: sha256("x") }],
          },
        },
      }),
    );
  });
});
