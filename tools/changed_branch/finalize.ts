// Name: Finalize Changed Titles
// Description: Run finalize on titles that have uncommitted git changes (staged or not)
import { execSync } from "child_process";
import { appRoot } from "../../config";
import { Logger } from "../../utils/logger";
import { hasChanges } from "../../utils/git";
import { forEachTitle } from "../../utils/title";

async function main(): Promise<void> {
  let finalized = 0;
  let failed = 0;

  await forEachTitle(async (id, dir) => {
    try {
      if (!hasChanges(dir)) {
        Logger.info(`Skip ${id} (no git changes)`);
        return;
      }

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
