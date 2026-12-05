/** Runs real pi sessions in-process with the faux provider and the memory extension. */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { type AssistantMessage, fauxAssistantMessage, fauxProvider, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import {
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	type ExtensionUIContext,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createMemoryExtension } from "../src/index.ts";

export interface Request {
	messages: Array<{ role: string; sections?: Record<string, string | null>; content?: unknown }>;
}

/** A text reply, one tool call, or a text reply built from the request, for one-off model calls. */
export type Step = string | { tool: string; args: JsonObject } | ((request: Request) => string);

export interface Harness {
	dir: string;
	cwd: string;
	memoryRoot: string;
	runtime: AgentSessionRuntime;
	requests: Request[];
	notices: string[];
	/** Every confirm dialog shown, title and message. */
	confirms: Array<{ title: string; message: string }>;
	/** What the next confirm dialogs answer. Defaults to false. */
	confirmAnswer: boolean;
	/** Keys the next custom dialogs receive, one array per dialog. Without one, a dialog gets y or n, then escape. */
	customKeys: string[][];
	/** Answers for the next input dialogs, in order. */
	inputs: string[];
	/** Queue the next model responses. A string is a text reply; an object is one tool call. */
	respond(...steps: Array<Step>): void;
	bind(mode?: "tui" | "print"): Promise<void>;
	dispose(): Promise<void>;
}

// SAFETY: the test drives only render and handleInput, and the factory reads only these members.
// biome-ignore lint/suspicious/noExplicitAny: a structural stand-in for pi's TUI, theme, and keybindings.
type CustomFactory = (tui: any, theme: any, keybindings: any, done: (v: unknown) => void) => { render(width: number): string[]; handleInput(data: string): void };

/** Theme stand-in: no colors, so rendered text is plain. */
const plainTheme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t, italic: (t: string) => t };

function stubUI(notices: string[], dialogs: { confirms: Array<{ title: string; message: string }>; answer(): boolean; keys(): string[] | undefined; inputs: string[] }): ExtensionUIContext {
	const noop = () => {};
	const ui = {
		notify: (m: string) => {
			notices.push(m);
		},
		setStatus: noop,
		theme: plainTheme,
		input: async () => dialogs.inputs.shift(),
		select: async () => undefined,
		editor: async () => undefined,
		confirm: async (title: string, message: string) => {
			dialogs.confirms.push({ title, message });
			return dialogs.answer();
		},
		// Drives a custom component like a user: render once to record what it shows, then press keys.
		// Answers with "y" or "n", which the memory dialogs accept.
		custom: async (factory: CustomFactory) =>
			new Promise((resolve) => {
				const keybindings = { matches: () => false };
				const tui = { requestRender: () => {} };
				const component = factory(tui, plainTheme, keybindings, resolve);
				const lines = component.render(80).map((l: string) => stripVTControlCharacters(l).trimEnd());
				dialogs.confirms.push({ title: lines.find((l: string) => /\S/.test(l) && !/^─+$/.test(l)) ?? "", message: lines.join("\n") });
				for (const key of dialogs.keys() ?? [dialogs.answer() ? "y" : "n"]) component.handleInput(key);
				// A dialog still open after its keys is cancelled, so a test never hangs.
				component.handleInput("\u001b");
			}),
		getToolsExpanded: () => false,
	};
	// SAFETY: pi copies the UI context's own properties, so every method the extension calls must be
	// an own property. The extension calls only the ones above.
	return ui as unknown as ExtensionUIContext;
}

export async function createHarness(opts: { contextFile?: string; now?: () => Date; flags?: Record<string, boolean | string>; root?: string } = {}): Promise<Harness> {
	const dir = mkdtempSync(join(tmpdir(), "pimem-e2e-"));
	const agentDir = join(dir, "agent");
	const cwd = join(dir, "proj");
	const memoryRoot = join(dir, "memory");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(cwd, { recursive: true });
	if (opts.contextFile) writeFileSync(join(cwd, "AGENTS.md"), opts.contextFile);

	const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }] });
	const requests: Request[] = [];
	const notices: string[] = [];
	const confirms: Array<{ title: string; message: string }> = [];
	const queue: Array<(request: Request) => AssistantMessage> = [];
	faux.setResponses(
		Array.from({ length: 400 }, () => (context: unknown) => {
			const request = structuredClone(context) as Request;
			requests.push(request);
			const next = queue.shift();
			return next ? next(request) : fauxAssistantMessage("ok");
		}),
	);
	const extension = createMemoryExtension({ root: opts.root ?? memoryRoot, settingsPath: join(agentDir, "settings.json"), now: opts.now });

	const createRuntime: CreateAgentSessionRuntimeFactory = async ({ cwd, sessionManager, sessionStartEvent }) => {
		const services = await createAgentSessionServices({
			cwd,
			agentDir,
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 1 } }),
			extensionFlagValues: new Map(Object.entries(opts.flags ?? {})),
			resourceLoaderOptions: { extensionFactories: [extension], noExtensions: true, noSkills: true },
		});
		services.modelRuntime.registerNativeProvider(faux.provider);
		await services.modelRuntime.setRuntimeApiKey("faux", "x");
		const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: faux.getModel(), thinkingLevel: "off" });
		return { ...created, services, diagnostics: services.diagnostics };
	};
	const runtime = await createAgentSessionRuntime(createRuntime, { cwd, agentDir, sessionManager: SessionManager.create(cwd, join(dir, "sessions")) });

	const harness: Harness = {
		dir,
		cwd,
		memoryRoot,
		runtime,
		requests,
		notices,
		confirms,
		confirmAnswer: false,
		customKeys: [],
		inputs: [],
		respond(...steps) {
			for (const step of steps) {
				queue.push((request) => {
					if (typeof step === "function") return fauxAssistantMessage(step(request));
					return typeof step === "string" ? fauxAssistantMessage(step) : fauxAssistantMessage(fauxToolCall(step.tool, step.args), { stopReason: "toolUse" });
				});
			}
		},
		async bind(mode = "tui") {
			await runtime.session.bindExtensions(mode === "tui" ? { uiContext: stubUI(notices, { confirms, answer: () => harness.confirmAnswer, keys: () => harness.customKeys.shift(), inputs: harness.inputs }), mode } : {});
		},
		async dispose() {
			await runtime.dispose();
		},
	};
	await harness.bind();
	return harness;
}

/** The memory section the model had in a request, after replaying its system messages. */
export function memorySection(request: Request): string | undefined {
	let current: string | undefined;
	for (const m of request.messages) {
		if (m.role !== "system" || !m.sections) continue;
		if ("memory" in m.sections) current = m.sections.memory ?? undefined;
	}
	return current;
}

export function systemMessageCount(request: Request): number {
	return request.messages.filter((m) => m.role === "system").length;
}
