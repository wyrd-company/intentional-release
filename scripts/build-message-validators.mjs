import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import standaloneCode from "ajv/dist/standalone/index.js";

const schema = JSON.parse(
  readFileSync(
    new URL(
      "../docs/specifications/release-approval.schema.v1.json",
      import.meta.url,
    ),
    "utf8",
  ),
);
const ajv = new Ajv2020({
  code: { source: true },
  ownProperties: true,
  strictTypes: false,
});
ajv.addSchema(schema);

const definitions = {
  isApprovalRequest: "approval-request",
  isAbandonRequest: "abandon-request",
  isPromoteDispatchInputs: "promote-dispatch-inputs",
  isAbandonDispatchInputs: "abandon-dispatch-inputs",
  isWorkflowProvenance: "workflow-provenance",
  isRefusal: "refusal",
};
const refs = Object.fromEntries(
  Object.entries(definitions).map(([name, definition]) => [
    name,
    `${schema.$id}#/$defs/${definition}`,
  ]),
);
const declarations = Object.keys(definitions)
  .map((name) => `export function ${name}(value: unknown): boolean;\n`)
  .join("");

const output = new URL("../.wrangler/", import.meta.url);
mkdirSync(output, { recursive: true });
for (const [extension, contents] of [
  ["cjs", standaloneCode(ajv, refs)],
  ["d.cts", declarations],
]) {
  const target = new URL(`release-approval-validators.${extension}`, output);
  const temporary = new URL(
    `release-approval-validators.${extension}.${process.pid}`,
    output,
  );
  writeFileSync(temporary, contents);
  renameSync(temporary, target);
}
