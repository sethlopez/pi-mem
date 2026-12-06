import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { readSettings } from "../src/settings.ts";
import { readMemoryOverrides, writeMemorySetting } from "../src/settingsfile.ts";
import { settingsLines } from "../src/settingsmenu.ts";
import { createHarness } from "./harness.ts";

function dir() {
	return mkdtempSync(join(tmpdir(), "pimem-settings-"));
}

describe("settings file", () => {
	it("writes one memory key, keeps every other key, and resetting removes the key and empty groups", async () => {
		const path = join(dir(), "settings.json");
		writeFileSync(path, `${JSON.stringify({ theme: "dark", packages: ["a"], "sethlopez/pi-mem": { review: { model: "x/y" } } }, null, 2)}\n`);
		await writeMemorySetting(path, "review.autoMaintain", false);
		await writeMemorySetting(path, "reminder.sessions", 2);
		let json = JSON.parse(readFileSync(path, "utf8"));
		assert.deepEqual(json, { theme: "dark", packages: ["a"], "sethlopez/pi-mem": { review: { model: "x/y", autoMaintain: false }, reminder: { sessions: 2 } } });
		assert.equal(readSettings(path).review.autoMaintain, false);
		assert.deepEqual([...(await readMemoryOverrides(path)).keys()].sort(), ["reminder.sessions", "review.autoMaintain", "review.model"]);

		await writeMemorySetting(path, "reminder.sessions", undefined);
		await writeMemorySetting(path, "review.autoMaintain", undefined);
		await writeMemorySetting(path, "review.model", undefined);
		json = JSON.parse(readFileSync(path, "utf8"));
		assert.deepEqual(json, { theme: "dark", packages: ["a"] });
		assert.ok(readFileSync(path, "utf8").endsWith("}\n"));
	});

	it("writes through a symlink and leaves it a symlink", async () => {
		const d = dir();
		mkdirSync(join(d, "dotfiles"));
		const real = join(d, "dotfiles", "settings.json");
		writeFileSync(real, "{}\n");
		const link = join(d, "settings.json");
		symlinkSync(real, link);
		await writeMemorySetting(link, "scopeBudgetBytes", 8192);
		assert.ok(lstatSync(link).isSymbolicLink());
		assert.deepEqual(JSON.parse(readFileSync(real, "utf8")), { "sethlopez/pi-mem": { scopeBudgetBytes: 8192 } });
	});

	it("creates the file when there is none, and refuses one that is not a JSON object", async () => {
		const d = dir();
		await writeMemorySetting(join(d, "new.json"), "reminder.flags", 20);
		assert.deepEqual(JSON.parse(readFileSync(join(d, "new.json"), "utf8")), { "sethlopez/pi-mem": { reminder: { flags: 20 } } });
		writeFileSync(join(d, "bad.json"), "[1]");
		await assert.rejects(writeMemorySetting(join(d, "bad.json"), "reminder.flags", 20), /not a JSON object/);
		assert.equal(readFileSync(join(d, "bad.json"), "utf8"), "[1]");
	});
});

describe("/mem settings", () => {
	const DOWN = "\u001b[B";
	it("changes a setting from the menu, removes it when set back to the default, and lists them outside the TUI", async () => {
		const h = await createHarness();
		try {
			const path = join(h.dir, "agent", "settings.json");
			writeFileSync(path, `${JSON.stringify({ theme: "dark" }, null, 2)}\n`);
			// Row 2 is "Maintain entries": enter turns it off, escape closes.
			h.customKeys.push([DOWN, "\r", "\u001b"]);
			await h.runtime.session.prompt("/mem settings");
			const menu = h.confirms.at(-1)?.message ?? "";
			assert.match(menu, /memory settings/);
			assert.match(menu, /Review model\s+current model \(default\)/);
			assert.match(menu, /Remind after sessions\s+5 \(default\)/);
			assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { theme: "dark", "sethlopez/pi-mem": { review: { autoMaintain: false } } });
			const shown = h.runtime.session.sessionManager.getEntries().filter((e) => e.type === "custom" && e.customType === "pi-mem/display");
			assert.match((shown.at(-1) as { data: { headline: string } }).data.headline, /memory settings · 1 changed/);

			// Back to the default: the key goes, not "true".
			h.customKeys.push([DOWN, "\r", "\u001b"]);
			await h.runtime.session.prompt("/mem settings");
			assert.match(h.confirms.at(-1)?.message ?? "", /Maintain entries\s+off/);
			assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { theme: "dark" });

			// Escape alone changes nothing.
			h.customKeys.push(["\u001b"]);
			await h.runtime.session.prompt("/mem settings");
			const last = h.runtime.session.sessionManager.getEntries().filter((e) => e.type === "custom" && e.customType === "pi-mem/display");
			assert.match((last.at(-1) as { data: { headline: string } }).data.headline, /memory settings unchanged/);

			// Outside the TUI: a list.
			writeFileSync(path, JSON.stringify({ "sethlopez/pi-mem": { reminder: { sessions: 2 } } }));
			const lines = await settingsLines(path);
			assert.ok(lines.includes("Remind after sessions: 2  (sethlopez/pi-mem.reminder.sessions)"), lines.join("\n"));
			assert.ok(lines.includes("Review token budget: 200K (default)"), lines.join("\n"));
		} finally {
			await h.dispose();
		}
	});
});
