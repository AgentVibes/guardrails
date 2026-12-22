import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { gitRoot } from "./gitDiff.js";
import { currentBranch, headSha, repoIdentity } from "./record/repoKey.js";

// Which code a result is about. A result belongs to one checkout in one state,
// not to a "project": two worktrees of a repo, or one worktree before and after
// a commit, give different findings, and a reader has to tell them apart.

export interface CheckoutState {
  /** Top of the working tree (each git worktree has its own); the cwd outside git. */
  root: string;
  /** `host/owner/name`, the same key the recording database uses. */
  repository: string;
  /** Absent outside git and before the first commit. */
  commit?: string;
  /** Absent on a detached HEAD. */
  branch?: string;
  /** Tracked changes or untracked files; absent outside git. */
  uncommittedChanges?: boolean;
  /** The `origin` remote as an absolute URI, without credentials. */
  repositoryUri?: string;
}

function git(root: string, args: string[]): string | undefined {
  const res = spawnSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  return res.error || res.status !== 0 ? undefined : res.stdout.trim();
}

/**
 * A git remote as an absolute URI that is safe to store: no user, password,
 * token or query. `git@host:owner/name.git` becomes `ssh://host/owner/name.git`.
 * Undefined for a local path.
 */
export function remoteUri(remote: string): string | undefined {
  const url = remote.trim();
  const scp = /^(?:[^@/\s]+@)?([^:/\s]{2,}):(?!\/\/)\/?(.+)$/.exec(url);
  const text = scp === null ? url : `ssh://${scp[1]}/${scp[2]}`;
  if (!/^(?:https?|ssh|git):\/\//i.test(text) || !URL.canParse(text)) return undefined;
  const parsed = new URL(text);
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.href;
}

/** `ignore` is the report itself: writing it into the checkout does not make the code dirty. */
function uncommittedChanges(root: string, ignore: string | undefined): boolean | undefined {
  const own = ignore === undefined ? undefined : relative(root, ignore).split(sep).join("/");
  const except =
    own === undefined || own === "" || own.startsWith("../")
      ? []
      : [`:(top,exclude,literal)${own}`];
  const status = git(root, [
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--",
    ":(top)",
    ...except,
  ]);
  return status === undefined ? undefined : status !== "";
}

/** The path git would show for a file that may not exist yet: its folder without symlinks. */
function realFile(path: string): string {
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch {
    // ast-grep-ignore: catch-empty -- the folder does not exist, so there is no file in it for git to report
    return path;
  }
}

export function checkoutState(cwd: string, ignore?: string): CheckoutState {
  const real = realpathSync(cwd);
  const root = gitRoot(real);
  if (root === undefined) return { root: real, repository: repoIdentity(real).key };
  const commit = headSha(root);
  const branch = currentBranch(root);
  const dirty = uncommittedChanges(
    root,
    ignore === undefined ? undefined : realFile(resolve(real, ignore)),
  );
  const origin = git(root, ["remote", "get-url", "origin"]);
  const uri = origin === undefined ? undefined : remoteUri(origin);
  return {
    root,
    repository: repoIdentity(root).key,
    ...(commit === undefined ? {} : { commit }),
    ...(branch === undefined ? {} : { branch }),
    ...(dirty === undefined ? {} : { uncommittedChanges: dirty }),
    ...(uri === undefined ? {} : { repositoryUri: uri }),
  };
}
