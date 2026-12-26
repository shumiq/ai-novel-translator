// Name: Fix Bad Characters (Changed Titles)
// Description: Fix bad/unwanted characters in translated Thai HTML for titles with uncommitted git changes
import { execSync } from "child_process";
import { appRoot } from "../../config";
import { Logger } from "../../utils/logger";
import { hasChanges } from "../../utils/git";
import { forEachTitle } from "../../utils/title";

async function main(): Promise<void> {
  let processed = 0;
  let failed = 0;

  await forEachTitle(async (id, dir) => {
    try {
      if (!hasChanges(dir)) {
        Logger.info(`Skip ${id} (no git changes)`);
        return;
      }

      Logger.info(`Fixing bad characters in ${id}...`);
      execSync("bun tools/this_branch/fix_bad_characters.ts", {
        cwd: appRoot,
        stdio: "inherit",
        env: { ...process.env, NOVEL_TITLE: id },
      });
      processed++;
    } catch (raw) {
      failed++;
      const message = raw instanceof Error ? raw.message : String(raw);
      Logger.error(`Failed to fix ${id}: ${message}`);
    }
  });

  Logger.done(`Fixed ${processed} title(s), ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  Logger.error(err.message);
  process.exit(1);
});
