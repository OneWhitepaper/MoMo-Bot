import { parseArgs } from "node:util";
import { canonicalAbsolute, contains, sha256, writeNewReport } from "./files.ts";
import { planMigration, readMapping } from "./manifest.ts";

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    source: { type: "string", multiple: true }, target: { type: "string", multiple: true },
    apply: { type: "boolean", multiple: true }, rollback: { type: "boolean", multiple: true },
    "expected-plan-sha256": { type: "string", multiple: true },
    "mapping-file": { type: "string", multiple: true }, "report-file": { type: "string", multiple: true },
  } });
  const single = (input?: string[]) => {
    if (input?.length !== 1) throw new Error();
    canonicalAbsolute(input[0]!);
    return input[0]!;
  };
  const source = single(values.source), target = single(values.target);
  const mappingFile = single(values["mapping-file"]), report = single(values["report-file"]);
  if (!process.getuid || contains(source, target) || contains(target, source) || mappingFile === report ||
    [mappingFile, report].some(path => contains(source, path) || contains(target, path))) throw new Error();
  const { value, digest } = readMapping(mappingFile);
  const actions = (values.apply?.length ?? 0) + (values.rollback?.length ?? 0);
  if (actions || values["expected-plan-sha256"]) {
    const expected = values["expected-plan-sha256"];
    if (actions !== 1 || expected?.length !== 1 || !/^[0-9a-f]{64}$/.test(expected[0]!)) throw new Error();
    const { runApplication } = await import("./application.ts");
    const result = runApplication({ action: values.apply ? "apply" : "rollback", source, target, report, expected: expected[0]!, mapping: value, mappingDigest: digest });
    process.stdout.write(`${result.phase} ${result.digest}\n`);
    process.exitCode = result.phase === "recovery_required" ? 2 : 0;
    return;
  }
  const plan = planMigration(source, target, value, digest);
  const contents = `${JSON.stringify(plan, null, 2)}\n`;
  writeNewReport(report, contents);
  process.stdout.write(`${plan.conflicts.length ? "blocked" : "planned"} ${sha256(contents)}\n`);
  process.exitCode = plan.conflicts.length ? 2 : 0;
}

try { await main(); }
catch {
  process.stderr.write("Migration refused. Use canonical paths and private marked copies; apply and rollback require the exact reviewed report digest.\n");
  process.exitCode = 2;
}
