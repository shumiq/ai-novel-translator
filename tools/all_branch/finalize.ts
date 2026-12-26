// Name: Finalize All Titles
// Description: Run finalize on every title
import { execSync } from "child_process";
import { appRoot } from "../../config";
import { Logger } from "../../utils/logger";
import { forEachTitle } from "../../utils/title";

async function main(): Promise<void> {
  let finalized = 0;
  let failed = 0;

  await forEachTitle(async (id) => {
    try {
      Logger.info(`Finalizing ${id}...`);
      execSync("bun tools/this_branch/finalize.ts", {
        cwd: appRoot,
        stdio: "inherit",
        env: { ...process.env, NOVEL_TITLE: id },
      });
      finalized++;
    } catch (raw) {
      failed++;
      const message = raw instanceof Error ? raw.message : String(raw);
      Logger.error(`Failed to finalize ${id}: ${message}`);
    }
  });

  Logger.done(`Finalized ${finalized} title(s), ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  Logger.error(err.message);
  process.exit(1);
});
