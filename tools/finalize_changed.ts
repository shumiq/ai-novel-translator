// Name: Finalize Changed Titles
// Description: Run finalize on titles that have uncommitted git changes (staged or not)
import { execSync } from "child_process";
import { appRoot } from "../config";
import { Logger } from "../utils/logger";
import { forEachTitle } from "../utils/title";

function hasChanges(dir: string): boolean {
  // All titles share one git worktree, so scope the status to this title's dir.
  const status = execSync("git status --porcelain -- .", {
    cwd: dir,
    encoding: "utf-8",
  });
  return status.trim().length > 0;
}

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
      execSync("bun tools/finalize.ts", {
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
