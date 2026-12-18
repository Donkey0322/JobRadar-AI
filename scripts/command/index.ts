import { Command } from "commander";

import { registerBoard } from "./board";
import { registerCompany } from "./company";
import { registerEmail } from "./email";
import { registerJob } from "./job";

const program = new Command();

program.name("jobradar");

const sync = program.command("sync");

sync.description("Sync jobs from community sources").action(async () => {
  const { default: checkConfig } = await import("./setup/check-config");
  await checkConfig();

  const { default: syncCommunity } = await import("./sync");
  await syncCommunity();
});

const scan = program.command("scan");
scan.description("Scan jobs from ATS patterns").action(async () => {
  const { default: checkConfig } = await import("./setup/check-config");
  await checkConfig();

  const { default: syncDiscover } = await import("./scan");
  await syncDiscover();
});

const notify = program.command("notify");

notify.command("latest").action(async () => {
  const { default: notifyLatest } = await import("./notify/latest");

  await notifyLatest();
});

notify
  .command("range")
  .argument("<from>")
  .argument("<to>")
  .action(async (from, to) => {
    const { default: notifyRange } = await import("./notify/range");

    await notifyRange(from, to);
  });

notify
  .command("commit")
  .argument("<commit>")
  .action(async (commit) => {
    const { default: notifyCommit } = await import("./notify/commit");

    await notifyCommit(commit);
  });

program
  .command("batch")
  .description("Submit and collect JD screening and optional qualifications via the Batch API")
  .option("--submit-only", "Submit queued jobs, then exit without waiting for results")
  .option("--retry-failed", "Queue jobs that used up their batch attempts, then run the batch")
  .action(async (options: { submitOnly?: boolean; retryFailed?: boolean }) => {
    const { default: checkConfig } = await import("./setup/check-config");
    await checkConfig();

    const { default: runBatch } = await import("./batch");
    await runBatch({
      submitOnly: Boolean(options.submitOnly),
      retryFailed: Boolean(options.retryFailed),
    });
  });

const setup = program.command("setup");

setup.command("check-config").action(async () => {
  const { default: checkConfig } = await import("./setup/check-config");
  await checkConfig();
});

setup.command("get-config").action(async () => {
  const { default: getConfig } = await import("./setup/get-config");
  await getConfig();
});

registerJob(program);
registerCompany(program);
registerBoard(program);
registerEmail(program);

program.parse();
