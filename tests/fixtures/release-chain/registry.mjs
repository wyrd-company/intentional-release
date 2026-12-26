// A fixture registry for the standalone chain's npm and crates.io publishers,
// ported from fixtures/registry.py of the spike on
// wyrd-company/intentional-release#123. It serves an npm registry under /npm/
// and a Cargo sparse registry under /crates/, keeps every upload in memory,
// and lists a version to installers only `delay` seconds after it accepted
// it, so a publisher meets the window in which a registry holds a version it
// does not list yet. It refuses a duplicate upload with the registries' own
// answers: npmjs's 403 "You cannot publish over the previously published
// versions", which npm/cli#6693 records, and crates.io's 400 "crate version
// `<version>` is already uploaded", from duplicate_version_error in
// rust-lang/crates.io's src/controllers/krate/publish.rs.
//
// Faults, each a list of npm package or crate names:
// - loseFirstReply: store the first upload, then answer 500, as a lost reply.
// - refuseFirst: refuse the first upload with 500 and store nothing.
// - tamperDownload: serve other bytes for the archive than were uploaded.
// - truncateFirst: answer the first download of the archive 200 with its
//   whole length, send only part of it, and close the connection.
// And:
// - tarballDelay: answer an npm tarball 404 until that many seconds after
//   the upload, so the listing comes before the download. Accepts seconds
//   for all tarballs or a map of package names to seconds.
// - hideFromCurl: hide every npm version from the first that many package
//   document reads by curl, while npm's client sees them, so the publisher's
//   read and npm's own disagree.
// - cargoDelay: list a crate to Cargo's own index reads that many seconds
//   after the upload instead of delay, as when Cargo's wait for the index,
//   which ends after 60 seconds whether or not the crate is listed, ends
//   before the index lists the crate to the publisher.
// - slow: { name: seconds } holds each read of that package's document,
//   tarball, index entry or download for that long before answering.
//
// seed() puts a version in the registry, listed at once unless its `at` is
// later, as an earlier release or attempt would have left it.

import { createHash } from "node:crypto";
import { createServer } from "node:http";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const integrity = (bytes) =>
  `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

// The path of a crate's entry in a sparse index.
export const indexPath = (name) => {
  const lower = name.toLowerCase();
  if (lower.length <= 2) return `${lower.length}/${lower}`;
  if (lower.length === 3) return `3/${lower[0]}/${lower}`;
  return `${lower.slice(0, 2)}/${lower.slice(2, 4)}/${lower}`;
};

export const startRegistry = async ({
  delay = 0,
  loseFirstReply = [],
  refuseFirst = [],
  tamperDownload = [],
  truncateFirst = [],
  tarballDelay = 0,
  hideFromCurl = 0,
  cargoDelay = delay,
  slow = {},
} = {}) => {
  const npm = new Map(); // name -> version -> { tarball, at, file, tag }
  const crates = new Map(); // lowercase name -> version -> { crate, at, entry }
  const uploads = new Map();
  const log = [];
  let curlReads = 0;
  const now = () => Date.now() / 1000;
  const listed = (record) => now() - record.at >= delay;
  const note = (message) => log.push(message);
  const fault = (name) => {
    uploads.set(name, (uploads.get(name) ?? 0) + 1);
    if (uploads.get(name) !== 1) return undefined;
    if (loseFirstReply.includes(name)) return "lose";
    if (refuseFirst.includes(name)) return "refuse";
    return undefined;
  };
  // Faults a test turns on once it has set the registry up: configFails
  // answers the sparse index's config.json 503, and redirectDocument answers
  // each npm package document 302 to a path that is not found.
  const faults = { configFails: false, redirectDocument: false };
  const downloads = new Map();
  // An archive's bytes as this download serves them, and whether to cut the
  // transfer short.
  const served = (name, bytes) => {
    downloads.set(name, (downloads.get(name) ?? 0) + 1);
    const cut = truncateFirst.includes(name) && downloads.get(name) === 1;
    const sent = tamperDownload.includes(name)
      ? Buffer.concat([bytes, Buffer.from("tampered")])
      : bytes;
    return cut ? [200, sent, "truncate"] : [200, sent];
  };
  // A held reply keeps no test process waiting once the registry closes.
  const hold = (name) =>
    new Promise((resolve) =>
      setTimeout(resolve, (slow[name] ?? 0) * 1000).unref(),
    );

  const npmDocument = (request, name) => {
    if ((request.headers["user-agent"] ?? "").startsWith("curl/")) {
      curlReads += 1;
      if (curlReads <= hideFromCurl) return undefined;
    }
    const versions = [...(npm.get(name) ?? new Map())].filter(([, record]) =>
      listed(record),
    );
    if (versions.length === 0) return undefined;
    const base = `http://${request.headers.host}`;
    return {
      name,
      "dist-tags": { latest: versions.at(-1)[0] },
      versions: Object.fromEntries(
        versions.map(([version, record]) => [
          version,
          {
            name,
            version,
            dist: {
              tarball: `${base}/npm/${name}/-/${record.file}`,
              integrity: record.integrity ?? integrity(record.tarball),
              shasum: createHash("sha1").update(record.tarball).digest("hex"),
            },
          },
        ]),
      ),
    };
  };

  const crateEntry = (meta, crate) => ({
    name: meta.name,
    vers: meta.vers,
    deps: (meta.deps ?? []).map((dep) => ({
      name: dep.explicit_name_in_toml ?? dep.name,
      req: dep.version_req,
      features: dep.features ?? [],
      optional: dep.optional ?? false,
      default_features: dep.default_features ?? true,
      target: dep.target ?? null,
      kind: dep.kind ?? "normal",
      ...(dep.explicit_name_in_toml ? { package: dep.name } : {}),
    })),
    cksum: sha256(crate),
    features: meta.features ?? {},
    yanked: false,
  });

  const handle = async (request, body) => {
    const path = decodeURIComponent(request.url.split("?")[0]);
    const base = `http://${request.headers.host}`;
    if (request.method === "GET" && path.startsWith("/npm/")) {
      const rest = path.slice("/npm/".length);
      const [name, file] = rest.split("/-/");
      await hold(name);
      if (file !== undefined) {
        for (const record of (npm.get(name) ?? new Map()).values()) {
          if (record.file !== file) continue;
          const delay =
            typeof tarballDelay === "number"
              ? tarballDelay
              : (tarballDelay[name] ?? 0);
          if (now() - record.at < delay) return [404, { error: "not found" }];
          return served(name, record.tarball);
        }
        return [404, { error: "not found" }];
      }
      if (faults.redirectDocument)
        return [302, "", { location: `${base}/moved` }];
      const document = npmDocument(request, name);
      return document ? [200, document] : [404, { error: "Not found" }];
    }
    if (request.method === "PUT" && path.startsWith("/npm/")) {
      const name = path.slice("/npm/".length);
      const document = JSON.parse(body.toString("utf8"));
      const [version] = Object.keys(document.versions);
      const [attachment] = Object.values(document._attachments);
      if (npm.get(name)?.has(version)) {
        note(`npm duplicate ${name}@${version}`);
        return [
          403,
          {
            error: `You cannot publish over the previously published versions: ${version}.`,
          },
        ];
      }
      const kind = fault(name);
      if (kind === "refuse") return [500, { error: "injected refusal" }];
      const tarball = Buffer.from(attachment.data, "base64");
      if (!npm.has(name)) npm.set(name, new Map());
      npm.get(name).set(version, {
        tarball,
        at: now(),
        file: `${name.split("/").at(-1)}-${version}.tgz`,
        tag: Object.keys(document["dist-tags"] ?? {})[0],
      });
      note(`npm accepted ${name}@${version}`);
      if (kind === "lose") return [500, { error: "injected lost reply" }];
      return [201, { ok: true }];
    }
    if (request.method === "GET" && path === "/crates/index/config.json") {
      if (faults.configFails) return [503, { error: "injected unavailable" }];
      return [200, { dl: `${base}/crates/dl`, api: `${base}/crates` }];
    }
    if (request.method === "GET" && path.startsWith("/crates/index/")) {
      const name = path.split("/").at(-1);
      await hold(name);
      const after = (request.headers["user-agent"] ?? "").startsWith("cargo")
        ? cargoDelay
        : delay;
      const lines = [...(crates.get(name) ?? new Map()).values()]
        .filter((record) => now() - record.at >= after)
        .map((record) => JSON.stringify(record.entry));
      return lines.length === 0 ? [404, ""] : [200, `${lines.join("\n")}\n`];
    }
    if (request.method === "GET" && path.startsWith("/crates/dl/")) {
      const [name, version] = path.slice("/crates/dl/".length).split("/");
      await hold(name);
      const record = crates.get(name.toLowerCase())?.get(version);
      if (!record) return [404, ""];
      return served(name, record.crate);
    }
    if (request.method === "PUT" && path === "/crates/api/v1/crates/new") {
      const metaLength = body.readUInt32LE(0);
      const meta = JSON.parse(body.subarray(4, 4 + metaLength).toString());
      const crateLength = body.readUInt32LE(4 + metaLength);
      const crate = body.subarray(8 + metaLength, 8 + metaLength + crateLength);
      const key = meta.name.toLowerCase();
      if (crates.get(key)?.has(meta.vers)) {
        note(`crates duplicate ${meta.name} ${meta.vers}`);
        return [
          400,
          {
            errors: [
              { detail: `crate version \`${meta.vers}\` is already uploaded` },
            ],
          },
        ];
      }
      const kind = fault(meta.name);
      if (kind === "refuse")
        return [500, { errors: [{ detail: "injected refusal" }] }];
      if (!crates.has(key)) crates.set(key, new Map());
      crates
        .get(key)
        .set(meta.vers, { crate, at: now(), entry: crateEntry(meta, crate) });
      note(`crates accepted ${meta.name} ${meta.vers}`);
      if (kind === "lose")
        return [500, { errors: [{ detail: "injected lost reply" }] }];
      return [
        200,
        { warnings: { invalid_categories: [], invalid_badges: [], other: [] } },
      ];
    }
    return [404, { error: "not found" }];
  };

  const sockets = new Set();
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", async () => {
      const [status, reply, extra] = await handle(
        request,
        Buffer.concat(chunks),
      );
      const bytes = Buffer.isBuffer(reply)
        ? reply
        : Buffer.from(
            typeof reply === "string" ? reply : JSON.stringify(reply),
          );
      if (response.destroyed) return;
      response.writeHead(status, {
        "Content-Length": bytes.length,
        ...(extra?.location ? { Location: extra.location } : {}),
      });
      if (extra === "truncate") {
        note(`cut short a download of ${request.url}`);
        response.write(bytes.subarray(0, 7), () => response.destroy());
        return;
      }
      response.end(bytes);
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${server.address().port}`;

  return {
    url,
    npm: `${url}/npm`,
    index: `${url}/crates/index`,
    log,
    // Seconds to hold each read of a package's or crate's files, by name,
    // which a test can change.
    slow,
    faults,
    // What the registry holds for an npm package or a crate.
    npmVersion: (name, version) => npm.get(name)?.get(version),
    crateVersion: (name, version) =>
      crates.get(name.toLowerCase())?.get(version),
    // Puts a version in the registry as an earlier upload would have.
    seedNpm: (
      name,
      version,
      tarball,
      { at = now() - delay, integrity } = {},
    ) => {
      if (!npm.has(name)) npm.set(name, new Map());
      npm.get(name).set(version, {
        tarball,
        at,
        integrity,
        file: `${name.split("/").at(-1)}-${version}.tgz`,
      });
    },
    seedCrate: (
      name,
      version,
      crate,
      { at = now() - delay, cksum, yanked = false } = {},
    ) => {
      const key = name.toLowerCase();
      if (!crates.has(key)) crates.set(key, new Map());
      crates.get(key).set(version, {
        crate,
        at,
        entry: {
          name,
          vers: version,
          deps: [],
          cksum: cksum ?? sha256(crate),
          features: {},
          yanked,
        },
      });
    },
    close: () =>
      new Promise((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(resolve);
      }),
  };
};
