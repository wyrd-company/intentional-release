#!/usr/bin/env node
// Only Docker and package-manager responses are simulated. The rendered
// host scripts decide which tests run, in what order, and how they end.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
appendFileSync(process.env.DOCKER_LOG, `${JSON.stringify(args)}\n`);
const result = (status, message) => {
  if (message) process.stderr.write(`${message}\n`);
  process.exit(status);
};

if (args[0] === "build" || args[0] === "rm") result(0);
if (args[0] === "run" && args.includes("--detach")) {
  process.stdout.write(`${args.at(-2)}\n`);
  result(0);
}
if (args.includes("systemctl")) {
  process.stdout.write("degraded\n");
  result(1);
}
if (args.includes("/chain/package.sh")) {
  process.stdout.write(`/staged/toha.${args.at(-4)}\t0.6.2\n`);
  result(0);
}
if (args.includes("/chain/install-in-system.sh")) {
  const phase = args[args.indexOf("/chain/install-in-system.sh") + 1];
  const system = args[1];
  const scenario = process.env.LINUX_SCENARIO;
  if (phase === "staged" && scenario === "conflict")
    result(1, "package conflicts with the base system");
  if (phase === "previous") {
    if (scenario === "unreadable") result(1, "repository unreachable");
    if (scenario === "empty") result(10);
    if (scenario === "newer") result(12, "0.6.3 is newer than the staged");
    if (
      scenario === "broken" ||
      (scenario === "fallback" && system.endsWith("-full"))
    ) {
      result(11, "old package conflicts with the base system");
    }
  }
  result(0);
}
if (
  args.includes("/chain/download-in-system.sh") ||
  args.includes("/chain/aur.sh")
) {
  if (process.env.LINUX_SCENARIO === "not-served")
    result(1, "Version 0.6.2 is missing");
  if (process.env.LINUX_SCENARIO === "final-attempt-cut-off") {
    const marker = `${process.env.DOCKER_LOG}.timed-out`;
    if (existsSync(marker)) result(124, "Refreshing the index");
    writeFileSync(marker, "");
    result(1, "Version 0.6.2 is missing");
  }
  if (
    process.env.LINUX_SCENARIO === "delayed" &&
    args.includes("deb") &&
    args.includes("arm64")
  ) {
    const marker = `${process.env.DOCKER_LOG}.retry`;
    if (!existsSync(marker)) {
      writeFileSync(marker, "");
      result(1, "Version 0.6.2 is missing");
    }
  }
  result(0);
}
if (args.includes("-c")) {
  if (process.env.LINUX_SCENARIO === "command-fails")
    result(71, "owner command failed");
  result(0);
}
result(77, `Unhandled fixture Docker arguments: ${JSON.stringify(args)}`);
