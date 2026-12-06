/**
 * Writing the `sethlopez/pi-mem` key of pi's global settings file, for `/mem settings`. Only that key
 * changes; every other byte of meaning stays. The file is written in place, so a symlink (such as
 * one into a dotfiles repository) stays a symlink. The lock is the one pi takes: a `<file>.lock`
 * directory, as `proper-lockfile` makes it.
 */

import { promises as fs } from "node:fs";
import { DEFAULT_SETTINGS, SETTINGS_KEY } from "./settings.ts";

/** A setting by its path under `sethlopez/pi-mem`, such as `review.autoMaintain`. */
export type SettingKey = "scopeBudgetBytes" | "footer" | "reminder.sessions" | "reminder.flags" | "reminder.tokens" | "review.model" | "review.autoMaintain" | "review.autoAddEntries" | "review.tokenBudget" | "review.minMessages";

export const SETTING_KEYS: SettingKey[] = ["review.model", "review.autoMaintain", "review.autoAddEntries", "reminder.sessions", "reminder.flags", "reminder.tokens", "review.tokenBudget", "review.minMessages", "scopeBudgetBytes", "footer"];

/** The built-in value, or undefined when the default is "unset" (`review.model`). */
export function defaultValue(key: SettingKey): string | number | boolean | undefined {
	const d = DEFAULT_SETTINGS;
	switch (key) {
		case "scopeBudgetBytes":
			return d.scopeBudgetBytes;
		case "footer":
			return d.footer;
		case "reminder.sessions":
			return d.reminder.sessions;
		case "reminder.flags":
			return d.reminder.flags;
		case "reminder.tokens":
			return d.reminder.tokens;
		case "review.model":
			return undefined;
		case "review.autoMaintain":
			return d.review.autoMaintain;
		case "review.autoAddEntries":
			return d.review.autoAddEntries;
		case "review.tokenBudget":
			return d.review.tokenBudget;
		case "review.minMessages":
			return d.review.minMessages;
	}
}

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
	return !!v && typeof v === "object" && !Array.isArray(v);
}

/** The values set under `sethlopez/pi-mem`, by key. Keys left out use the default. */
export async function readMemoryOverrides(path: string): Promise<Map<SettingKey, unknown>> {
	const out = new Map<SettingKey, unknown>();
	let raw: unknown;
	try {
		raw = JSON.parse((await fs.readFile(path, "utf8")).replace(/^\uFEFF/, ""));
	} catch {
		return out;
	}
	const memory = isObject(raw) ? raw[SETTINGS_KEY] : undefined;
	if (!isObject(memory)) return out;
	for (const key of SETTING_KEYS) {
		const [a, b] = key.split(".") as [string, string | undefined];
		const group = memory[a];
		let v: unknown = group;
		if (b) v = isObject(group) ? group[b] : undefined;
		if (v !== undefined) out.set(key, v);
	}
	return out;
}

const LOCK_STALE_MS = 10_000;

async function lock(path: string): Promise<() => Promise<void>> {
	const dir = `${path}.lock`;
	for (let attempt = 0; attempt < 50; attempt++) {
		try {
			await fs.mkdir(dir);
			return async () => {
				await fs.rmdir(dir).catch(() => {});
			};
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
			const stat = await fs.stat(dir).catch(() => undefined);
			if (stat && Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
				await fs.rmdir(dir).catch(() => {});
				continue;
			}
			await new Promise((r) => setTimeout(r, 20));
		}
	}
	throw new Error(`${path} is locked by another pi process`);
}

/**
 * Sets one `sethlopez/pi-mem` setting, or removes it (`undefined`) so the default applies. Empty objects left
 * behind are removed too, so resetting everything removes the `sethlopez/pi-mem` key. The file's other keys
 * and its trailing newline are kept.
 */
export async function writeMemorySetting(path: string, key: SettingKey, value: string | number | boolean | undefined): Promise<void> {
	const release = await lock(path);
	try {
		let text: string | undefined;
		try {
			text = await fs.readFile(path, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
		}
		const parsed: unknown = text?.trim() ? JSON.parse(text.replace(/^\uFEFF/, "")) : {};
		if (!isObject(parsed)) throw new Error(`${path} is not a JSON object`);
		const memory: Json = isObject(parsed[SETTINGS_KEY]) ? { ...(parsed[SETTINGS_KEY] as Json) } : {};
		const [a, b] = key.split(".") as [string, string | undefined];
		if (b) {
			const group: Json = isObject(memory[a]) ? { ...(memory[a] as Json) } : {};
			if (value === undefined) delete group[b];
			else group[b] = value;
			if (Object.keys(group).length === 0) delete memory[a];
			else memory[a] = group;
		} else if (value === undefined) delete memory[a];
		else memory[a] = value;
		const next: Json = { ...parsed };
		if (Object.keys(memory).length === 0) delete next[SETTINGS_KEY];
		else next[SETTINGS_KEY] = memory;
		const newline = text === undefined || text.endsWith("\n") ? "\n" : "";
		// writeFile follows a symlink and keeps it; a temp file and rename would replace it.
		await fs.writeFile(path, `${JSON.stringify(next, null, 2)}${newline}`, "utf8");
	} finally {
		await release();
	}
}
