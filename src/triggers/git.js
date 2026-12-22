// Where a branch points and which commits came since. Git itself runs through safe-git.js, and nothing is fetched.
import { existsSync, realpathSync } from "node:fs";
import { openRepository } from "../safe-git.js";

const MAX_SUBJECTS = 20;

/** Why a branch name is refused, or undefined when it is safe to look up. */
export function branchError(branch) {
  if (typeof branch !== "string" || branch.length === 0) return "Branch must be a non-empty string.";
  if (branch.length > 256) return "Branch name is too long.";
  if (branch.startsWith("-")) return 'Branch must not start with "-".';
  if (/[\u0000-\u001f\u007f-\u009f]/.test(branch)) return "Branch must not contain control characters.";
  if (
    /[~^:?*[\\\s]|\.\.|@\{/.test(branch) || branch.endsWith(".")
    || branch.split("/").some((segment) => !segment || segment.startsWith(".") || segment.endsWith(".lock"))
  ) {
    return "Branch is not a valid branch name.";
  }
  return undefined;
}

/** The commit a local or remote-tracking branch points to, as { commit }, or { error }. */
export async function readBranchHead({ folder, branch }) {
  const problem = branchError(branch);
  if (problem) return { error: problem };
  if (!existsSync(folder)) return { error: "Folder does not exist." };
  let repository;
  try {
    repository = await openRepository(realpathSync.native(folder));
    const commit = await repository.branchCommit(branch);
    return commit ? { commit } : { error: `Branch "${branch}" was not found.` };
  } catch (error) {
    return { error: error.message };
  } finally {
    repository?.close();
  }
}

/** First lines of the newest commits that `to` has and `from` has not. Empty when that cannot be told. */
export async function readCommitSubjects({ folder, from, to }) {
  let repository;
  try {
    repository = await openRepository(realpathSync.native(folder));
    return await repository.commitSubjects(from, to, MAX_SUBJECTS);
  } catch {
    return []; // the job names both commits anyway
  } finally {
    repository?.close();
  }
}
