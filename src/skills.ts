/**
 * Private skills: procedures the user walked through in several sessions, written as
 * `skills/<name>/SKILL.md` under the project or global memory directory, never in a repository.
 * The review proposes them; each waits in `digest.json` until two or more sessions back it, and the
 * user accepts it in the digest. pi learns of the directories through `resources_discover`, so a
 * new skill takes effect in the next conversation.
 */

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { isValidSlug, type Scope } from "./entry.ts";
import { exists } from "./fsutil.ts";
import { checkStoredText } from "./safety.ts";
import type { HeldSkill, Store } from "./store.ts";

/** Sessions that must show a procedure before the digest offers it as a skill. */
export const MIN_SKILL_SESSIONS = 2;
export const MAX_SKILL_NAME_CHARS = 64;
export const MAX_SKILL_DESCRIPTION_CHARS = 1_024;
/** Short enough to show whole in the digest, so the user sees every line before accepting. */
export const MAX_SKILL_BODY_CHARS = 3_000;

/** Why a proposed skill is unusable, or undefined when it is fine. */
export function checkSkill(s: { name: string; description: string; body: string }): string | undefined {
	if (!isValidSlug(s.name) || s.name.length > MAX_SKILL_NAME_CHARS) return `"${s.name}" is not a valid skill name (lowercase a-z, 0-9, and -)`;
	const description = s.description.trim();
	if (!description) return "the description is empty";
	if (description.length > MAX_SKILL_DESCRIPTION_CHARS) return `the description is ${description.length} characters; the limit is ${MAX_SKILL_DESCRIPTION_CHARS}`;
	const body = s.body.trim();
	if (!body) return "the steps are empty";
	if (body.length > MAX_SKILL_BODY_CHARS) return `the steps are ${body.length} characters; the limit is ${MAX_SKILL_BODY_CHARS}`;
	return checkStoredText({ description, steps: body }, { injection: true });
}

/** A skill's file text: frontmatter with name and description, then the steps. */
export function skillText(s: { name: string; description: string; body: string }): string {
	const description = s.description.trim().replace(/\s+/g, " ");
	return `---\nname: ${s.name}\ndescription: ${JSON.stringify(description)}\n---\n\n${s.body.trim()}\n`;
}

export function skillPath(store: Store, scope: Scope, name: string): string {
	return join(store.skillsDir(scope), name, "SKILL.md");
}

/** Skill names already written, in both scopes. */
export async function existingSkills(store: Store): Promise<Array<{ scope: Scope; name: string }>> {
	const out: Array<{ scope: Scope; name: string }> = [];
	for (const scope of store.scopes()) {
		let names: string[];
		try {
			names = await fs.readdir(store.skillsDir(scope));
		} catch {
			continue;
		}
		for (const name of names.sort()) if (await exists(join(store.skillsDir(scope), name, "SKILL.md"))) out.push({ scope, name });
	}
	return out;
}

/** The skill directories pi should load: those that exist. */
export async function skillDirs(store: Store): Promise<string[]> {
	const dirs: string[] = [];
	for (const scope of store.scopes()) if (await exists(store.skillsDir(scope))) dirs.push(store.skillsDir(scope));
	return dirs;
}

/** Distinct sessions behind a held skill. */
export function skillSessionCount(skill: HeldSkill): number {
	return new Set(skill.sessions.map((s) => s.session)).size;
}
