/** Project identity: one ID per main repository root, shared by its worktrees. */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string | undefined> {
	try {
		const { stdout } = await run("git", args, { cwd, timeout: 3000 });
		return stdout.trim();
	} catch {
		return undefined;
	}
}

function real(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/**
 * The main root for `cwd`, or undefined in the home directory, which gets no project memory.
 * - Normal repository or linked worktree: the parent of the common `.git` directory.
 * - Bare repository with worktrees: the bare repository directory.
 * - Submodule: the submodule's own worktree, not the superproject.
 * - Outside git: `cwd` itself.
 */
export async function projectRoot(cwd: string): Promise<string | undefined> {
	const out = await git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-superproject-working-tree"]);
	let root: string;
	if (out === undefined) {
		root = real(cwd);
	} else {
		const [commonDir = "", superproject = ""] = out.split("\n");
		if (superproject) {
			root = (await git(cwd, ["rev-parse", "--show-toplevel"])) ?? real(cwd);
		} else if (basename(commonDir) === ".git") {
			root = dirname(commonDir);
		} else {
			root = commonDir;
		}
		root = real(root);
	}
	return root === real(homedir()) ? undefined : root;
}

/**
 * The ID is the root path with `/` turned into `-`, like pi's session directories. Two paths that
 * encode the same (`/a-b` and `/a/b`) are told apart by `meta.json`, see `projectIdFor`.
 */
export function encodeRoot(root: string): string {
	return root.replace(/^[/\\]+/, "").replace(/[/\\:]/g, "-") || "root";
}

export function disambiguate(id: string, root: string): string {
	return `${id}-${createHash("sha256").update(root).digest("hex").slice(0, 8)}`;
}

/** The hash of the repository's first commit, for noticing a moved repository. */
export async function rootCommit(root: string): Promise<string | undefined> {
	const out = await git(root, ["rev-list", "--max-parents=0", "HEAD"]);
	return out?.split("\n").sort()[0] || undefined;
}
