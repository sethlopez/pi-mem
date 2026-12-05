import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { footerText } from "../src/footer.ts";

const none = { sessions: 0, flags: 0, pending: 0, overflow: 0, unreadable: 0, readOnly: false, relink: false, off: false };

describe("footer status", () => {
	it("is hidden when nothing applies", () => {
		assert.equal(footerText("labels", none), undefined);
		assert.equal(footerText("icons", none), undefined);
	});

	it("names counts with short labels or icons, in the same order", () => {
		const counts = { ...none, sessions: 3, flags: 1, pending: 2, overflow: 1, unreadable: 1 };
		assert.equal(footerText("labels", counts), "pi-mem: 3 sess · 1 flag · 2 pend · 1 over · 1 bad");
		assert.equal(footerText("icons", counts), "pi-mem: ≡ 3  ⚑ 1  ⧗ 2  ⇡ 1  ✗ 1");
	});

	it("puts states in parentheses before the counts, as words in both styles, and shows them with no counts", () => {
		const all = { ...none, sessions: 3, flags: 1, readOnly: true, off: true, relink: true };
		assert.equal(footerText("icons", all), "pi-mem(ro, off, relink?): ≡ 3  ⚑ 1");
		assert.equal(footerText("labels", all), "pi-mem(ro, off, relink?): 3 sess · 1 flag");
		assert.equal(footerText("icons", { ...none, off: true }), "pi-mem(off)");
	});
});
