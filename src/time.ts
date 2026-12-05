/** Time helpers. Everything is stored in UTC, to the second, and shown in local time. */

export const DAY_MS = 86_400_000;

/** Renewal windows in days, indexed by the renewals so far. Past the end, the entry is permanent. */
export const RENEWAL_WINDOWS_DAYS = [7, 14, 28, 56] as const;

export function iso(date: Date): string {
	return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

/** `20261204T211403Z`, for file names. */
export function stamp(date: Date): string {
	return iso(date).replace(/[-:]/g, "");
}

export function parseIso(value: string | undefined): Date | undefined {
	if (!value) return undefined;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? undefined : date;
}

function endOfLocalDay(date: Date): Date {
	const end = new Date(date);
	end.setHours(23, 59, 59, 0);
	return end;
}

const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

export type Until = { kind: "permanent" } | { kind: "at"; at: Date };

/**
 * Turns the user's `until` into an absolute time, using this machine's clock and time zone.
 * Accepts a duration (`12h`, `3d`, `2w`, `1m`), a weekday (`friday`, `fri`), a date
 * (`2026-12-18`), or `permanent`.
 */
export function parseUntil(input: string, now: Date): Until | { error: string } {
	const value = input.trim().toLowerCase();
	if (value === "permanent") return { kind: "permanent" };

	const duration = /^(\d+)\s*(h|d|w|m)$/.exec(value);
	if (duration) {
		const amount = Number(duration[1]);
		if (amount <= 0) return { error: `until must be in the future: ${input}` };
		const at = new Date(now);
		switch (duration[2]) {
			case "h":
				at.setTime(at.getTime() + amount * 3_600_000);
				break;
			case "d":
				at.setTime(at.getTime() + amount * DAY_MS);
				break;
			case "w":
				at.setTime(at.getTime() + amount * 7 * DAY_MS);
				break;
			default:
				at.setMonth(at.getMonth() + amount);
		}
		return { kind: "at", at };
	}

	const weekday = WEEKDAYS.findIndex((day) => day === value || day.slice(0, 3) === value);
	if (weekday >= 0) {
		// The nearest such day whose end is still ahead. On a Friday, "friday" means today.
		const at = endOfLocalDay(now);
		at.setDate(at.getDate() + ((weekday - at.getDay() + 7) % 7));
		return { kind: "at", at };
	}

	const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
	if (date) {
		const at = new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3]), 23, 59, 59);
		if (at.getMonth() !== Number(date[2]) - 1) return { error: `not a real date: ${input}` };
		if (at <= now) return { error: `until must be in the future: ${input}` };
		return { kind: "at", at };
	}

	return {
		error: `until must be a duration (3d, 2w, 1m), a weekday (friday), a date (2026-12-18), or "permanent", not "${input}"`,
	};
}

export interface RenewalState {
	expires?: string;
	renewals: number;
	lastRenewed?: string;
}

/**
 * One renewal step. Sets `expires` to the later of its current value and the base time plus the
 * next window, then counts the renewal. Past the last window, `expires` is removed.
 */
export function renew(state: RenewalState, base: Date): RenewalState {
	const window = RENEWAL_WINDOWS_DAYS[state.renewals];
	const next: RenewalState = { renewals: state.renewals + 1, lastRenewed: iso(base) };
	if (window === undefined || state.expires === undefined) return next;
	const candidate = base.getTime() + window * DAY_MS;
	const current = parseIso(state.expires)?.getTime() ?? 0;
	next.expires = iso(new Date(Math.max(candidate, current)));
	return next;
}

function localDay(date: Date): string {
	return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
}

export interface RateLimitState extends RenewalState {
	created?: string;
	renewable: boolean;
}

/**
 * Whether a citation or review renewal at `at` counts. The entry must be renewable and not
 * permanent, at least half of the window the renewal would grant must have passed since the last
 * renewal (or creation), and no renewal may have happened earlier the same local calendar day.
 * The fastest path to permanent is then 3.5 + 7 + 14 + 28 days.
 */
export function mayRenew(state: RateLimitState, at: Date): boolean {
	if (!state.renewable || state.expires === undefined) return false;
	const window = RENEWAL_WINDOWS_DAYS[state.renewals];
	if (window === undefined) return false;
	const last = parseIso(state.lastRenewed ?? state.created);
	if (!last) return true;
	if (localDay(last) === localDay(at)) return false;
	return at.getTime() - last.getTime() >= (window * DAY_MS) / 2;
}

const DATE_FORMAT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric" });
const TIME_FORMAT = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" });

/** `Dec 11`, in local time. */
export function shortDate(value: string | Date): string {
	return DATE_FORMAT.format(typeof value === "string" ? new Date(value) : value);
}

/** `4:13 PM`, in local time. */
export function shortTime(value: string | Date): string {
	return TIME_FORMAT.format(typeof value === "string" ? new Date(value) : value);
}
