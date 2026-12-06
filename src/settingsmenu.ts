/**
 * `/mem settings`: the `sethlopez/pi-mem` settings as a list like pi's `/settings`, built from pi's own
 * `SettingsList`. Each row shows its value and whether it is the default. Choosing the default
 * removes the key from `settings.json` instead of writing the value, so a later change to a
 * default reaches the user.
 */

import { homedir } from "node:os";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Component, fuzzyFilter, getKeybindings, type SettingItem, SettingsList, type SettingsListTheme, SelectList, type SelectListTheme } from "@earendil-works/pi-tui";
import { FOOTER_STYLES, MIN_REVIEW_CONTEXT, SETTINGS_KEY } from "./settings.ts";
import { defaultValue, readMemoryOverrides, type SettingKey, SETTING_KEYS, writeMemorySetting } from "./settingsfile.ts";

interface Spec {
	label: string;
	about: string;
	/** Choices offered besides the default and the current value. */
	choices?: readonly (number | string)[];
	format?: (n: number) => string;
}

function tokens(n: number): string {
	if (n >= 1_000_000) return `${n / 1_000_000}M`;
	if (n >= 1000) return `${n / 1000}K`;
	return String(n);
}
const bytes = (n: number) => (n >= 1024 ? `${n / 1024} KB` : `${n} B`);

const SPECS: Record<SettingKey, Spec> = {
	"review.model": { label: "Review model", about: "The model /mem review calls. Unset, the review uses the session's current model." },
	"review.autoMaintain": { label: "Maintain entries", about: `on: the review renews entries and applies merges, contradictions, drift fixes, trims, and reasons itself, except to entries you wrote or edited by hand. off: all of it waits in the digest, and so do new entries. A model with under ${MIN_REVIEW_CONTEXT / 1000}K context only proposes either way.` },
	"review.autoAddEntries": { label: "Save review entries", about: "on: entries the review finds that the agent did not save are saved as active. off: they wait as pending in the digest for you to accept." },
	"reminder.sessions": { label: "Remind after sessions", about: "Notify when this many sessions wait for /mem review.", choices: [2, 3, 5, 10, 20] },
	"reminder.flags": { label: "Remind after flags", about: "Notify when this many flags wait for /mem review.", choices: [5, 10, 20, 50] },
	"reminder.tokens": { label: "Remind after tokens", about: "Notify when unreviewed sessions add up to this many new tokens (cache reads not counted).", choices: [200_000, 500_000, 1_000_000, 2_000_000], format: tokens },
	"review.tokenBudget": { label: "Review token budget", about: "Input tokens one /mem review run may spend. Sessions left over wait for the next run.", choices: [50_000, 100_000, 200_000, 500_000, 1_000_000], format: tokens },
	"review.minMessages": { label: "Minimum user messages", about: "User messages a session needs before it counts and is reviewed.", choices: [2, 3, 5, 10] },
	footer: { label: "Footer style", about: "How the footer status names its counts. labels: pi-mem: 3 sess · 1 flag · 2 pend. icons: pi-mem: ≡ 3  ⚑ 1  ⧗ 2. States such as read-only and off are always words, in parentheses: pi-mem(ro, off): ≡ 3.", choices: FOOTER_STYLES },
	scopeBudgetBytes: { label: "Prompt budget per scope", about: "Entry text injected per scope (global, project). Entries past it show as index lines. Applies from the next conversation.", choices: [2048, 4096, 8192, 16_384], format: bytes },
};

const DEFAULT_MARK = " (default)";

function show(key: SettingKey, value: unknown): string {
	if (value === undefined) return key === "review.model" ? "current model" : "";
	if (typeof value === "boolean") return value ? "on" : "off";
	if (typeof value === "number") return (SPECS[key].format ?? String)(value);
	return String(value);
}

/** The row's text for a value, marked when it is the default. */
function label(key: SettingKey, value: unknown): string {
	const d = defaultValue(key);
	return `${show(key, value)}${value === d ? DEFAULT_MARK : ""}`;
}

/** A row's label, with a dot when the user set the value. */
function marked(key: SettingKey, set: boolean): string {
	return `${set ? "• " : "  "}${SPECS[key].label}`;
}

function description(key: SettingKey, set: boolean): string {
	const d = defaultValue(key);
	return `${SPECS[key].about} Default: ${show(key, d)}.${set ? " Set in settings.json." : ""}`;
}

export interface SettingsChange {
	key: SettingKey;
	value: string | number | boolean | undefined;
}

/** One line per setting, for print, json, and rpc mode. */
export async function settingsLines(path: string): Promise<string[]> {
	const set = await readMemoryOverrides(path);
	return SETTING_KEYS.map((key) => {
		const value = set.has(key) ? set.get(key) : defaultValue(key);
		return `${SPECS[key].label}: ${label(key, value)}${set.has(key) ? `  (${SETTINGS_KEY}.${key})` : ""}`;
	});
}

/** A model picker: type to filter, enter to choose, escape to go back. */
function modelPicker(models: string[], current: string, theme: SelectListTheme, done: (value?: string) => void): Component {
	const options = [{ value: "", label: `current model${DEFAULT_MARK}`, description: "whatever the session uses" }, ...models.map((m) => ({ value: m, label: m }))];
	let query = "";
	let list: SelectList;
	const build = () => {
		const shown = query ? fuzzyFilter(options, query, (o) => o.label) : options;
		list = new SelectList(shown, Math.min(Math.max(shown.length, 1), 10), theme);
		const at = shown.findIndex((o) => o.value === current);
		if (at >= 0) list.setSelectedIndex(at);
		list.onSelect = (item) => done(item.value);
		list.onCancel = () => done(undefined);
	};
	build();
	return {
		render: (width: number) => [theme.selectedText("Review model"), `  filter: ${query}`, "", ...list.render(width)],
		invalidate: () => list.invalidate(),
		handleInput(data: string) {
			const kb = getKeybindings();
			if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.down") || kb.matches(data, "tui.select.confirm") || kb.matches(data, "tui.select.cancel")) {
				list.handleInput(data);
				return;
			}
			if (data === "\x7f" || data === "\b") query = query.slice(0, -1);
			else if (data.length === 1 && data >= " ") query += data;
			else return;
			build();
		},
	};
}

/**
 * Opens the menu. Each change is written to `settings.json` as it is made. Resolves with the
 * changes once the user closes the menu.
 */
export async function settingsMenu(ctx: ExtensionContext, path: string): Promise<{ changes: SettingsChange[]; errors: string[] }> {
	const set = await readMemoryOverrides(path);
	const models = ctx.modelRegistry
		.getAvailable()
		.map((m) => `${m.provider}/${m.id}`)
		.sort();
	const changes: SettingsChange[] = [];
	const errors: string[] = [];
	const writes: Promise<void>[] = [];

	await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
		const listTheme: SettingsListTheme = {
			label: (text, selected) => (selected ? theme.fg("accent", text) : text),
			value: (text, selected) => (selected ? theme.fg("accent", text) : theme.fg("muted", text)),
			description: (text) => theme.fg("dim", text),
			cursor: theme.fg("accent", "→ "),
			hint: (text) => theme.fg("dim", text),
		};
		const selectTheme: SelectListTheme = {
			selectedPrefix: (text) => theme.fg("accent", text),
			selectedText: (text) => theme.fg("accent", text),
			description: (text) => theme.fg("muted", text),
			scrollInfo: (text) => theme.fg("muted", text),
			noMatch: (text) => theme.fg("muted", text),
		};
		/** Display text to the value it stands for, per row. */
		const meaning = new Map<SettingKey, Map<string, string | number | boolean | undefined>>();
		const items: SettingItem[] = SETTING_KEYS.map((key) => {
			const current = set.has(key) ? set.get(key) : defaultValue(key);
			const item: SettingItem = { id: key, label: marked(key, set.has(key)), currentValue: label(key, current), description: description(key, set.has(key)) };
			const map = new Map<string, string | number | boolean | undefined>();
			if (key === "review.autoMaintain" || key === "review.autoAddEntries") {
				for (const v of [true, false]) map.set(label(key, v), v);
			} else if (key === "review.model") {
				const model = typeof current === "string" ? current : "";
				item.submenu = (_value, close) =>
					modelPicker(models, model, selectTheme, (picked) => {
						if (picked === undefined) return close();
						const value = picked || undefined;
						meaning.get(key)?.set(label(key, value), value);
						close(label(key, value));
					});
			} else if (key === "footer") {
				for (const v of FOOTER_STYLES) map.set(label(key, v), v);
			} else {
				const d = defaultValue(key) as number;
				const values = new Set([...((SPECS[key].choices ?? []) as number[]), d]);
				if (typeof current === "number") values.add(current);
				for (const v of [...values].sort((a, b) => a - b)) map.set(label(key, v), v);
			}
			if (map.size > 0) item.values = [...map.keys()];
			meaning.set(key, map);
			return item;
		});
		const list = new SettingsList(
			items,
			items.length,
			listTheme,
			(id, shown) => {
				const key = id as SettingKey;
				const value = meaning.get(key)?.get(shown);
				// The default is never written: removing the key lets a later default apply.
				const stored = value === defaultValue(key) ? undefined : value;
				const item = items.find((i) => i.id === id);
				if (item) {
					item.description = description(key, stored !== undefined);
					item.label = marked(key, stored !== undefined);
				}
				changes.push({ key, value: stored });
				writes.push(writeMemorySetting(path, key, stored).catch((err: unknown) => void errors.push(`${key}: ${(err as Error).message}`)));
				tui.requestRender();
			},
			() => done(undefined),
		);
		return {
			render: (width: number) => {
				const line = theme.fg("border", "─".repeat(Math.max(20, width)));
				const shown = path.startsWith(`${homedir()}/`) ? `~${path.slice(homedir().length)}` : path;
				return [line, "", ` ${theme.fg("accent", theme.bold("memory settings"))}`, ` ${theme.fg("dim", `${shown} · values you set are marked •; choosing a default removes the key`)}`, "", ...list.render(width), "", line];
			},
			invalidate: () => list.invalidate(),
			handleInput(data: string) {
				list.handleInput(data);
				tui.requestRender();
			},
		};
	});
	await Promise.all(writes);
	return { changes, errors };
}
