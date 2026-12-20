/**
 * rpiv-todo-completed-hide — Pi patch extension for `@juicesharp/rpiv-todo`.
 *
 * Fixes completed todo items remaining in the bottom `rpiv-todos` overlay panel
 * without modifying `node_modules/@juicesharp/rpiv-todo` (survives package
 * upgrades and syncs via `~/.pi/agent/extensions`):
 *
 * 1. Queues completed tasks at state-update time (`tool_execution_end`) rather
 *    than inside expanded `renderWidget()`, so completions while collapsed or
 *    before a repaint are never missed.
 * 2. Folds/hides completed tasks immediately on `agent_end` (when the agent run
 *    finishes, unregistering the panel if all tasks are completed and leaving
 *    only unfinished tasks otherwise), with `agent_start` retained as a safety
 *    net for out-of-band updates.
 * 3. Immediately hides restored historical completed tasks on `session_start`
 *    (`/reload`, startup, resume, session switch, fork), `session_tree`, and
 *    idle `session_compact` instead of resurrecting them (while mid-run
 *    auto-compaction preserves in-flight progress).
 * 4. Includes upgrade-compatibility probing, multi-tier widget interception
 *    (`InteractiveMode.prototype` -> `ctx.ui.setWidget` -> event override),
 *    forward-compatible snapshot parsing, fail-open protection, and a
 *    `/rpiv-todo-patch` diagnostic command.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import {
	InteractiveMode,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionUIContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import {
	truncateToWidth,
	type Component,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

const DEFAULT_WIDGET_KEY = "rpiv-todos";
const DEFAULT_TOOL_NAME = "todo";
const DEFAULT_STATE_ENTRY_TYPE = "rpiv-todo-state";
const DIAGNOSTIC_COMMAND = "rpiv-todo-patch";
const HEADING_ROW = 0;

const DEFAULT_MAX_WIDGET_LINES = 12;
const DEFAULT_COLLAPSE_KEY = "ctrl+shift+t";
const COLLAPSE_KEY_OFF = "off";

type TaskId = number | string;
type TaskStatus = "pending" | "in_progress" | "completed" | "deleted" | (string & {});

interface Task {
	id: TaskId;
	subject: string;
	status: TaskStatus;
	description?: string;
	activeForm?: string;
	owner?: string;
	blockedBy?: TaskId[];
	metadata?: Record<string, unknown>;
}

interface TaskState {
	tasks: Task[];
	nextId?: number;
}

interface ParsedToolSnapshot extends TaskState {
	action?: string;
	error?: string;
}

interface TodoConfig {
	maxWidgetLines?: number;
	collapseKey?: string;
}

type HookTier = "prototype" | "ui-proxy" | "event-override" | "inactive";

interface UpstreamContract {
	installed: boolean;
	packageDir?: string;
	version?: string;
	widgetKey: string;
	toolName: string;
	stateEntryType: string;
	usesSetWidget: boolean;
	usesForceRenderToggle: boolean;
	warnings: string[];
}

type WidgetFactory = (tui: TUI, theme: Theme) => Component;
type SetWidgetFn = ExtensionUIContext["setWidget"];
type SetExtensionWidgetFn = (
	this: unknown,
	key: string,
	content: string[] | WidgetFactory | undefined,
	options?: { placement?: "aboveEditor" | "belowEditor" },
) => void;

interface PatchController {
	interceptSetWidget(
		host: unknown,
		original: SetExtensionWidgetFn,
		key: string,
		content: string[] | WidgetFactory | undefined,
		options?: { placement?: "aboveEditor" | "belowEditor" },
	): boolean;
}

const ORIGINAL_SET_WIDGET_SYM = Symbol.for("pi.rpivTodoCompletedHide.originalSetExtensionWidget");
const ACTIVE_CONTROLLER_SYM = Symbol.for("pi.rpivTodoCompletedHide.activeController");
const UI_ORIGINAL_SET_WIDGET_SYM = Symbol.for("pi.rpivTodoCompletedHide.uiOriginalSetWidget");
const UI_ACTIVE_CONTROLLER_SYM = Symbol.for("pi.rpivTodoCompletedHide.uiActiveController");

type PatchedInteractiveProto = {
	setExtensionWidget?: SetExtensionWidgetFn;
	[ORIGINAL_SET_WIDGET_SYM]?: SetExtensionWidgetFn;
	[ACTIVE_CONTROLLER_SYM]?: PatchController;
};

type PatchedUIContext = ExtensionUIContext & {
	[UI_ORIGINAL_SET_WIDGET_SYM]?: SetWidgetFn;
	[UI_ACTIVE_CONTROLLER_SYM]?: PatchController;
};

const SPECIAL_KEYS = new Set([
	"escape",
	"esc",
	"enter",
	"return",
	"tab",
	"space",
	"backspace",
	"delete",
	"insert",
	"clear",
	"home",
	"end",
	"pageup",
	"pagedown",
	"up",
	"down",
	"left",
	"right",
	...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
]);

const MODIFIERS = new Set(["ctrl", "shift", "alt", "super"]);

function isStaleCtxError(error: unknown): boolean {
	return /stale after session replacement/.test(String(error));
}

function sid(ctx: { sessionManager: { getSessionId(): string } }): string {
	return ctx.sessionManager.getSessionId() ?? "";
}

function taskKey(id: TaskId): string {
	return `${typeof id}:${String(id)}`;
}

function emptyState(): TaskState {
	return { tasks: [], nextId: 1 };
}

function resolveAgentDir(): string {
	const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
	if (envDir) {
		if (envDir === "~") return homedir();
		if (envDir.startsWith("~/")) return join(homedir(), envDir.slice(2));
		return envDir;
	}
	return join(homedir(), ".pi", "agent");
}

function findRpivTodoPackageDir(): string | undefined {
	const agentDir = resolveAgentDir();
	const candidates: string[] = [join(agentDir, "npm", "node_modules", "@juicesharp", "rpiv-todo")];

	// Also check local path entries in settings.json in case rpiv-todo is linked locally.
	const settingsPath = join(agentDir, "settings.json");
	if (existsSync(settingsPath)) {
		try {
			const parsed = JSON.parse(readFileSync(settingsPath, "utf8")) as { packages?: unknown };
			if (Array.isArray(parsed.packages)) {
				for (const item of parsed.packages) {
					const raw =
						typeof item === "string"
							? item
							: item && typeof item === "object" && typeof (item as { source?: unknown }).source === "string"
								? (item as { source: string }).source
								: undefined;
					if (!raw || raw.startsWith("npm:") || raw.startsWith("git:") || !/rpiv-todo/i.test(raw)) continue;
					candidates.push(isAbsolute(raw) ? raw : resolve(agentDir, raw));
				}
			}
		} catch {
			// Ignore malformed settings.json and rely on standard npm path.
		}
	}

	for (const dir of candidates) {
		if (existsSync(join(dir, "package.json"))) return dir;
	}
	return undefined;
}

function readFirstExisting(packageDir: string, relativePaths: readonly string[]): string | undefined {
	for (const rel of relativePaths) {
		const full = join(packageDir, rel);
		if (!existsSync(full)) continue;
		try {
			return readFileSync(full, "utf8");
		} catch {
			// Continue to next candidate.
		}
	}
	return undefined;
}

function extractConstString(source: string | undefined, name: string): string | undefined {
	if (!source) return undefined;
	const pattern = new RegExp(`\\b(?:export\\s+)?(?:const|let|var)\\s+${name}\\s*(?::[^=]+)?=\\s*["'\`]([^"'\`]+)["'\`]`);
	return pattern.exec(source)?.[1];
}

function probeUpstreamContract(): UpstreamContract {
	const warnings: string[] = [];
	const packageDir = findRpivTodoPackageDir();
	if (!packageDir) {
		return {
			installed: false,
			widgetKey: DEFAULT_WIDGET_KEY,
			toolName: DEFAULT_TOOL_NAME,
			stateEntryType: DEFAULT_STATE_ENTRY_TYPE,
			usesSetWidget: false,
			usesForceRenderToggle: false,
			warnings,
		};
	}

	let version: string | undefined;
	try {
		const pkg = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8")) as { version?: unknown };
		if (typeof pkg.version === "string") version = pkg.version;
	} catch {
		warnings.push("Failed to parse @juicesharp/rpiv-todo/package.json; using default contract.");
	}

	const overlaySource = readFirstExisting(packageDir, [
		"todo-overlay.ts",
		"todo-overlay.js",
		"src/todo-overlay.ts",
		"dist/todo-overlay.js",
		"index.ts",
		"dist/index.js",
	]);
	const typesSource = readFirstExisting(packageDir, [
		"tool/types.ts",
		"tool/types.js",
		"src/tool/types.ts",
		"dist/tool/types.js",
		"todo.ts",
		"dist/todo.js",
		"index.ts",
		"dist/index.js",
	]);

	const widgetKey = extractConstString(overlaySource, "WIDGET_KEY") ?? DEFAULT_WIDGET_KEY;
	const toolName = extractConstString(typesSource, "TOOL_NAME") ?? DEFAULT_TOOL_NAME;
	const stateEntryType = extractConstString(typesSource, "STATE_ENTRY_TYPE") ?? DEFAULT_STATE_ENTRY_TYPE;

	const usesSetWidget = overlaySource ? /\bsetWidget\s*\(/.test(overlaySource) : true;
	const usesForceRenderToggle = overlaySource ? /requestRender\s*\(\s*true\s*\)/.test(overlaySource) : true;

	if (overlaySource && !usesSetWidget) {
		warnings.push(
			`@juicesharp/rpiv-todo@${version ?? "unknown"} overlay no longer appears to call setWidget(); patch may not intercept it.`,
		);
	}
	if (overlaySource && !usesForceRenderToggle) {
		warnings.push(
			`@juicesharp/rpiv-todo@${version ?? "unknown"} toggleCollapse() no longer calls requestRender(true); shortcut collapse sync may be unavailable.`,
		);
	}

	return {
		installed: true,
		packageDir,
		version,
		widgetKey,
		toolName,
		stateEntryType,
		usesSetWidget,
		usesForceRenderToggle,
		warnings,
	};
}

function isTaskId(value: unknown): value is TaskId {
	return (typeof value === "number" && Number.isSafeInteger(value)) || (typeof value === "string" && value.length > 0);
}

/**
 * Forward-compatible task parser: accepts standard rpiv-todo tasks and ignores
 * unknown fields or future status values so minor upstream schema additions do
 * not silently break snapshot replay.
 */
function parseTask(value: unknown): Task | undefined {
	if (!value || typeof value !== "object") return undefined;
	const t = value as Record<string, unknown>;
	if (!isTaskId(t.id) || typeof t.subject !== "string" || typeof t.status !== "string" || t.status.length === 0) {
		return undefined;
	}
	const blockedBy =
		Array.isArray(t.blockedBy) && t.blockedBy.every(isTaskId) ? [...t.blockedBy] : undefined;
	return {
		id: t.id,
		subject: t.subject,
		status: t.status,
		...(typeof t.description === "string" ? { description: t.description } : {}),
		...(typeof t.activeForm === "string" ? { activeForm: t.activeForm } : {}),
		...(typeof t.owner === "string" ? { owner: t.owner } : {}),
		...(blockedBy ? { blockedBy } : {}),
		...(t.metadata && typeof t.metadata === "object" && !Array.isArray(t.metadata)
			? { metadata: t.metadata as Record<string, unknown> }
			: {}),
	};
}

function parseTaskSnapshot(value: unknown): ParsedToolSnapshot | undefined {
	if (!value || typeof value !== "object") return undefined;
	const v = value as Record<string, unknown>;
	if (!Array.isArray(v.tasks)) return undefined;
	const tasks: Task[] = [];
	for (const rawTask of v.tasks) {
		const parsed = parseTask(rawTask);
		if (!parsed) return undefined;
		tasks.push(parsed);
	}
	const nextId = typeof v.nextId === "number" && Number.isSafeInteger(v.nextId) ? v.nextId : undefined;
	return {
		tasks,
		...(nextId !== undefined ? { nextId } : {}),
		...(typeof v.action === "string" ? { action: v.action } : {}),
		...(typeof v.error === "string" ? { error: v.error } : {}),
	};
}

function cloneState(details: TaskState): TaskState {
	return {
		tasks: details.tasks.map((task) => ({
			...task,
			...(task.blockedBy ? { blockedBy: [...task.blockedBy] } : {}),
		})),
		...(details.nextId !== undefined ? { nextId: details.nextId } : {}),
	};
}

function replayFromBranch(
	ctx: { sessionManager: { getBranch(): Iterable<unknown> } },
	contract: Pick<UpstreamContract, "stateEntryType" | "toolName">,
): TaskState {
	let fromEntries: TaskState | undefined;
	let fromToolResults: TaskState | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		const e = entry as {
			type?: string;
			customType?: string;
			data?: unknown;
			message?: { role?: string; toolName?: string; details?: unknown };
		};
		if (e.type === "custom") {
			if (e.customType === contract.stateEntryType) {
				const parsed = parseTaskSnapshot(e.data);
				if (parsed) fromEntries = cloneState(parsed);
			}
			continue;
		}
		if (e.type !== "message") continue;
		const msg = e.message;
		if (msg?.role !== "toolResult" || msg.toolName !== contract.toolName) continue;
		const parsed = parseTaskSnapshot(msg.details);
		if (parsed) fromToolResults = cloneState(parsed);
	}
	return fromEntries ?? fromToolResults ?? emptyState();
}

function sanitizeTerminalText(value: string): string {
	return value
		.replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, "")
		.replace(/(?:\u001b\]|\u009d)[^\u0007\u009c\u001b]*(?:\u0007|\u009c|\u001b\\)?/g, "")
		.replace(/\u001b./g, "")
		.replace(/[\u2028\u2029]/g, " ")
		.replace(/[\u0000-\u001f\u007f-\u009f]/g, (ch) => (ch === "\n" || ch === "\r" || ch === "\t" ? " " : ""))
		.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}

function loadTodoConfig(): TodoConfig {
	const defaultDir = join(homedir(), ".config");
	const xdgRaw = process.env.XDG_CONFIG_HOME?.trim();
	let primaryDir = defaultDir;
	if (xdgRaw) {
		const expanded = xdgRaw === "~" ? homedir() : xdgRaw.startsWith("~/") ? join(homedir(), xdgRaw.slice(2)) : xdgRaw;
		if (isAbsolute(expanded)) primaryDir = expanded;
	}
	const candidates = [
		join(primaryDir, "rpiv-todo", "config.json"),
		...(primaryDir !== defaultDir ? [join(defaultDir, "rpiv-todo", "config.json")] : []),
	];
	for (const filePath of candidates) {
		if (!existsSync(filePath)) continue;
		try {
			const parsed = JSON.parse(readFileSync(filePath, "utf8"));
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed as TodoConfig;
			}
		} catch {
			// Ignore malformed config and fall back to defaults.
		}
	}
	return {};
}

function getMaxWidgetLines(): number {
	const lines = loadTodoConfig().maxWidgetLines;
	if (lines === 0) return 0;
	if (typeof lines !== "number" || lines < 3) return DEFAULT_MAX_WIDGET_LINES;
	return lines;
}

function isValidCollapseKeySpec(spec: string): boolean {
	if (!spec || spec.startsWith("+") || spec.endsWith("+") || spec.includes("++")) return false;
	const parts = spec.split("+");
	const base = parts[parts.length - 1] ?? "";
	const modifiers = parts.slice(0, -1);
	if (modifiers.length !== new Set(modifiers).size) return false;
	if (!modifiers.every((m) => MODIFIERS.has(m))) return false;
	return base.length === 1 ? /[a-z0-9_\-!@#$%^&*()|~`'":;,./<>?[\]{}=\\]/.test(base) : SPECIAL_KEYS.has(base);
}

function resolveCollapseKey(): string {
	const raw = loadTodoConfig().collapseKey;
	const trimmed = typeof raw === "string" ? raw.trim().toLowerCase() : undefined;
	if (trimmed === undefined || trimmed === "") return DEFAULT_COLLAPSE_KEY;
	if (trimmed === COLLAPSE_KEY_OFF) return COLLAPSE_KEY_OFF;
	return isValidCollapseKeySpec(trimmed) ? trimmed : DEFAULT_COLLAPSE_KEY;
}

function formatStatusLabel(status: TaskStatus): string {
	return status === "in_progress" ? "in progress" : status;
}

function overlayStatusGlyph(status: TaskStatus, theme: Theme): string {
	switch (status) {
		case "pending":
			return theme.fg("dim", "○");
		case "in_progress":
			return theme.fg("warning", "◐");
		case "completed":
			return theme.fg("success", "✓");
		case "deleted":
			return theme.fg("error", "✗");
		default:
			return theme.fg("dim", "○");
	}
}

function formatOverlayTaskLine(task: Task, theme: Theme, showId: boolean): string {
	const glyph = overlayStatusGlyph(task.status, theme);
	const subjectColor =
		task.status === "in_progress"
			? "accent"
			: task.status === "completed" || task.status === "deleted"
				? "muted"
				: "text";
	let subject = theme.fg(subjectColor, sanitizeTerminalText(task.subject));
	if (task.status === "completed" || task.status === "deleted") {
		subject = theme.strikethrough(subject);
	}
	let line = `${glyph}`;
	if (showId) line += ` ${theme.fg("dim", `#${task.id}`)}`;
	line += ` ${subject}`;
	if (task.status === "in_progress" && task.activeForm) {
		line += ` ${theme.fg("muted", `(${sanitizeTerminalText(task.activeForm)})`)}`;
	}
	if (task.blockedBy && task.blockedBy.length > 0) {
		line += ` ${theme.fg("muted", `⛓ ${task.blockedBy.map((id) => `#${id}`).join(",")}`)}`;
	}
	return line;
}

function selectOverlayLayout(
	tasks: readonly Task[],
	budget: number,
): { visible: readonly Task[]; hiddenCompleted: number; truncatedTail: number } {
	if (tasks.length <= budget) {
		return { visible: tasks, hiddenCompleted: 0, truncatedTail: 0 };
	}
	const innerBudget = Math.max(0, budget - 1);
	const nonCompleted = tasks.filter((t) => t.status !== "completed");
	const totalCompleted = tasks.length - nonCompleted.length;
	if (nonCompleted.length <= innerBudget) {
		const kept = new Set<Task>(nonCompleted);
		for (const task of tasks) {
			if (kept.size >= innerBudget) break;
			if (task.status === "completed") kept.add(task);
		}
		const visible = tasks.filter((task) => kept.has(task));
		const shownCompleted = visible.filter((task) => task.status === "completed").length;
		return { visible, hiddenCompleted: totalCompleted - shownCompleted, truncatedTail: 0 };
	}
	const visible = nonCompleted.slice(0, innerBudget);
	return {
		visible,
		hiddenCompleted: totalCompleted,
		truncatedTail: nonCompleted.length - innerBudget,
	};
}

function installPrototypeWidgetHook(controller: PatchController): { installed: boolean; uninstall: () => void } {
	const proto = InteractiveMode?.prototype as PatchedInteractiveProto | undefined;
	if (!proto) return { installed: false, uninstall: () => {} };

	const descriptor = Object.getOwnPropertyDescriptor(proto, "setExtensionWidget");
	if (!descriptor?.configurable || typeof descriptor.value !== "function") {
		return { installed: false, uninstall: () => {} };
	}

	if (!proto[ORIGINAL_SET_WIDGET_SYM]) {
		const original = descriptor.value as SetExtensionWidgetFn;
		proto[ORIGINAL_SET_WIDGET_SYM] = original;
		const wrapped: SetExtensionWidgetFn = function (key, content, options) {
			const active = proto[ACTIVE_CONTROLLER_SYM];
			if (active && active.interceptSetWidget(this, original, key, content, options)) {
				return;
			}
			return original.call(this, key, content, options);
		};
		Object.defineProperty(proto, "setExtensionWidget", {
			...descriptor,
			value: wrapped,
		});
	}

	proto[ACTIVE_CONTROLLER_SYM] = controller;
	return {
		installed: true,
		uninstall: () => {
			if (proto[ACTIVE_CONTROLLER_SYM] === controller) {
				proto[ACTIVE_CONTROLLER_SYM] = undefined;
			}
		},
	};
}

function installUIWidgetHook(
	ui: ExtensionUIContext,
	controller: PatchController,
): { installed: boolean; uninstall: () => void } {
	const target = ui as PatchedUIContext;
	const descriptor = Object.getOwnPropertyDescriptor(target, "setWidget");
	if (typeof target.setWidget !== "function") {
		return { installed: false, uninstall: () => {} };
	}
	if (descriptor && !descriptor.configurable && !descriptor.writable) {
		return { installed: false, uninstall: () => {} };
	}

	if (!target[UI_ORIGINAL_SET_WIDGET_SYM]) {
		const original = target.setWidget.bind(target);
		target[UI_ORIGINAL_SET_WIDGET_SYM] = original;
		const wrapped: SetWidgetFn = (key, content, options) => {
			const active = target[UI_ACTIVE_CONTROLLER_SYM];
			if (
				active &&
				active.interceptSetWidget(
					target,
					function (k, c, o) {
						return original(k, c as never, o);
					},
					key,
					content as string[] | WidgetFactory | undefined,
					options,
				)
			) {
				return;
			}
			return original(key, content, options);
		};
		try {
			target.setWidget = wrapped;
		} catch {
			return { installed: false, uninstall: () => {} };
		}
	}

	target[UI_ACTIVE_CONTROLLER_SYM] = controller;
	return {
		installed: true,
		uninstall: () => {
			if (target[UI_ACTIVE_CONTROLLER_SYM] === controller) {
				target[UI_ACTIVE_CONTROLLER_SYM] = undefined;
			}
		},
	};
}

class PatchedTodoOverlay implements PatchController {
	private contract: UpstreamContract;
	private hookTier: HookTier = "inactive";
	private uiCtx: ExtensionUIContext | undefined;
	private tui: TUI | undefined;
	private state: TaskState = emptyState();
	private activeSessionId = "";
	private completedTaskIdsPendingHide = new Set<string>();
	private hiddenCompletedTaskIds = new Set<string>();
	private lastNextId: number | undefined;
	private collapsed = false;
	private mounted = false;
	private inAgentRun = false;
	private internalWidgetCall = false;
	private failOpen = false;
	private runtimeWarnings: string[] = [];
	private notifiedWarning = false;
	private uninstallUIHook: () => void = () => {};

	constructor(contract: UpstreamContract) {
		this.contract = contract;
	}

	getContract(): UpstreamContract {
		return this.contract;
	}

	setContract(contract: UpstreamContract): void {
		this.contract = contract;
	}

	getHookTier(): HookTier {
		return this.hookTier;
	}

	setHookTier(tier: HookTier): void {
		this.hookTier = tier;
	}

	isFailOpen(): boolean {
		return this.failOpen;
	}

	getActiveSessionId(): string {
		return this.activeSessionId;
	}

	getDiagnostics(): string {
		const visible = this.selectVisibleTasks();
		const allWarnings = [...this.contract.warnings, ...this.runtimeWarnings];
		const lines = [
			`rpiv-todo-completed-hide status: ${this.failOpen ? "FAIL-OPEN (disabled for safety)" : this.contract.installed ? "active" : "standby (rpiv-todo not detected)"}`,
			`upstream: @juicesharp/rpiv-todo@${this.contract.version ?? "not installed"}`,
			`contract: widgetKey=${this.contract.widgetKey} · tool=${this.contract.toolName} · entry=${this.contract.stateEntryType}`,
			`hook tier: ${this.hookTier} · mounted=${this.mounted} · collapsed=${this.collapsed} · inRun=${this.inAgentRun}`,
			`tasks: total=${this.state.tasks.length} · visible=${visible.length} · pendingHide=${this.completedTaskIdsPendingHide.size} · hiddenCompleted=${this.hiddenCompletedTaskIds.size}`,
		];
		if (allWarnings.length > 0) {
			lines.push("warnings:");
			for (const warning of allWarnings) lines.push(`  - ${warning}`);
		}
		return lines.join("\n");
	}

	claimForeground(sessionId: string, ui: ExtensionUIContext, prototypeHookInstalled: boolean): boolean {
		if (this.activeSessionId === "") {
			this.activeSessionId = sessionId;
		}
		if (sessionId !== this.activeSessionId) return false;
		if (this.uiCtx !== undefined && ui !== this.uiCtx) {
			this.uninstallUIHook();
			this.uninstallUIHook = () => {};
			this.tui = undefined;
			this.mounted = false;
		}
		this.uiCtx = ui;

		if (prototypeHookInstalled) {
			this.hookTier = "prototype";
		} else {
			const uiHook = installUIWidgetHook(ui, this);
			this.uninstallUIHook = uiHook.uninstall;
			this.hookTier = uiHook.installed ? "ui-proxy" : "event-override";
		}
		return true;
	}

	notifyCompatibilityWarningsIfNeeded(): void {
		if (this.notifiedWarning || !this.uiCtx) return;
		const allWarnings = [...this.contract.warnings, ...this.runtimeWarnings];
		if (allWarnings.length === 0) return;
		this.notifiedWarning = true;
		this.uiCtx.notify(
			`[rpiv-todo-completed-hide] Compatibility notice (${this.contract.version ?? "unknown"}):\n${allWarnings.join("\n")}\nRun /${DIAGNOSTIC_COMMAND} for details.`,
			"warning",
		);
	}

	reportRuntimeIncompatibility(message: string, triggerFailOpen = false): void {
		if (!this.runtimeWarnings.includes(message)) {
			this.runtimeWarnings.push(message);
		}
		if (triggerFailOpen) {
			this.failOpen = true;
		}
		this.notifyCompatibilityWarningsIfNeeded();
	}

	setInAgentRun(running: boolean): void {
		this.inAgentRun = running;
	}

	isInAgentRun(): boolean {
		return this.inAgentRun;
	}

	resetTracking(): void {
		this.completedTaskIdsPendingHide.clear();
		this.hiddenCompletedTaskIds.clear();
		this.lastNextId = undefined;
	}

	applyRestoredState(next: TaskState, hideCompletedImmediately: boolean): void {
		if (this.failOpen) return;
		this.state = cloneState(next);
		if (hideCompletedImmediately) {
			this.resetTracking();
			this.lastNextId = this.state.nextId;
			for (const task of this.state.tasks) {
				if (task.status === "completed") {
					this.hiddenCompletedTaskIds.add(taskKey(task.id));
				}
			}
		} else {
			this.reconcileCompletedTracking(false);
		}
		this.syncWidget();
	}

	applyLiveState(next: TaskState, wasCleared = false): void {
		if (this.failOpen) return;
		this.state = cloneState(next);
		this.reconcileCompletedTracking(wasCleared);
		this.syncWidget();
	}

	hideCompletedTasks(): void {
		if (this.failOpen) return;
		if (this.completedTaskIdsPendingHide.size === 0) {
			if (this.selectVisibleTasks().length === 0 && this.mounted) {
				this.syncWidget();
			}
			return;
		}
		for (const key of this.completedTaskIdsPendingHide) {
			this.hiddenCompletedTaskIds.add(key);
		}
		this.completedTaskIdsPendingHide.clear();
		this.syncWidget();
	}

	disposeForeground(): void {
		if (this.uiCtx && this.mounted && !this.failOpen) {
			try {
				this.callSetWidget(this.uiCtx.setWidget.bind(this.uiCtx), this.contract.widgetKey, undefined);
			} catch {
				// Ignore stale UI proxy errors during teardown.
			}
		}
		this.uninstallUIHook();
		this.uninstallUIHook = () => {};
		this.uiCtx = undefined;
		this.tui = undefined;
		this.state = emptyState();
		this.activeSessionId = "";
		this.mounted = false;
		this.collapsed = false;
		this.inAgentRun = false;
		this.failOpen = false;
		this.runtimeWarnings = [];
		this.notifiedWarning = false;
		this.resetTracking();
	}

	interceptSetWidget(
		host: unknown,
		original: SetExtensionWidgetFn,
		key: string,
		content: string[] | WidgetFactory | undefined,
		options?: { placement?: "aboveEditor" | "belowEditor" },
	): boolean {
		if (this.failOpen || this.internalWidgetCall || key !== this.contract.widgetKey) return false;

		if (content === undefined) {
			this.mounted = false;
			original.call(host, key, undefined, options);
			return true;
		}

		if (typeof content !== "function") {
			this.reportRuntimeIncompatibility(
				`Upstream registered "${key}" with non-factory content; patch entered fail-open mode to avoid breaking the widget.`,
				true,
			);
			return false;
		}

		const upstreamFactory = content;
		const wrappedFactory: WidgetFactory = (tui, factoryTheme) => {
			this.tui = tui;
			// Proxy TUI given to upstream rpiv-todo so its collapse shortcut
			// (`toggleCollapse()` -> `tui.requestRender(true)`) toggles our overlay.
			const tuiProxy = Object.create(tui) as TUI;
			tuiProxy.requestRender = (force?: boolean) => {
				if (force === true) {
					if (this.mounted && this.selectVisibleTasks().length > 0) {
						this.collapsed = !this.collapsed;
						this.tui?.requestRender(true);
					}
					return;
				}
				this.tui?.requestRender();
			};
			let upstreamComponent: Component | undefined;
			try {
				upstreamComponent = upstreamFactory(tuiProxy, factoryTheme);
			} catch {
				upstreamComponent = undefined;
			}
			return this.createPatchedComponent(factoryTheme, upstreamComponent);
		};

		this.mounted = true;
		original.call(host, key, wrappedFactory, options ?? { placement: "aboveEditor" });
		return true;
	}

	private reconcileCompletedTracking(forceReset: boolean): void {
		const nextIdReset =
			this.lastNextId !== undefined && this.state.nextId !== undefined && this.state.nextId < this.lastNextId;
		if (forceReset || nextIdReset) {
			this.resetTracking();
		}
		if (this.state.nextId !== undefined) {
			this.lastNextId = this.state.nextId;
		}

		const completedKeys = new Set(
			this.state.tasks.filter((task) => task.status === "completed").map((task) => taskKey(task.id)),
		);
		for (const key of this.completedTaskIdsPendingHide) {
			if (!completedKeys.has(key)) this.completedTaskIdsPendingHide.delete(key);
		}
		for (const key of this.hiddenCompletedTaskIds) {
			if (!completedKeys.has(key)) this.hiddenCompletedTaskIds.delete(key);
		}
		// Queue every currently completed, still-visible task at state-refresh time
		// so collapsed panels or unrepainted updates never miss hiding.
		for (const key of completedKeys) {
			if (!this.hiddenCompletedTaskIds.has(key)) {
				this.completedTaskIdsPendingHide.add(key);
			}
		}
	}

	private selectVisibleTasks(): Task[] {
		return this.state.tasks.filter(
			(task) =>
				task.status !== "deleted" && !(task.status === "completed" && this.hiddenCompletedTaskIds.has(taskKey(task.id))),
		);
	}

	private syncWidget(): void {
		if (!this.uiCtx || this.failOpen) return;
		const visible = this.selectVisibleTasks();

		if (visible.length === 0) {
			this.collapsed = false;
			if (this.mounted || this.contract.installed) {
				this.callSetWidget(this.uiCtx.setWidget.bind(this.uiCtx), this.contract.widgetKey, undefined);
				this.mounted = false;
			}
			return;
		}

		if (!this.mounted) {
			this.callSetWidget(
				this.uiCtx.setWidget.bind(this.uiCtx),
				this.contract.widgetKey,
				(tui, factoryTheme) => {
					this.tui = tui;
					return this.createPatchedComponent(factoryTheme);
				},
				{ placement: "aboveEditor" },
			);
			this.mounted = true;
		} else {
			this.tui?.requestRender();
		}
	}

	private callSetWidget(
		setWidget: SetWidgetFn,
		key: string,
		content: string[] | WidgetFactory | undefined,
		options?: { placement?: "aboveEditor" | "belowEditor" },
	): void {
		this.internalWidgetCall = true;
		try {
			setWidget(key, content, options);
		} finally {
			this.internalWidgetCall = false;
		}
	}

	private createPatchedComponent(factoryTheme: Theme, upstreamComponent?: Component): Component {
		return {
			render: (width: number) => this.renderWidget(this.uiCtx?.theme ?? factoryTheme, width),
			invalidate: () => {
				upstreamComponent?.invalidate?.();
			},
			handleMouse: (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
				if (this.selectVisibleTasks().length === 0) return undefined;
				if (event.type !== "click" || event.button !== "left") return undefined;
				if (event.shift || event.alt || event.ctrl) return undefined;
				if (event.y !== HEADING_ROW) return undefined;
				this.collapsed = !this.collapsed;
				this.tui?.requestRender(true);
				return { handled: true };
			},
		};
	}

	private renderWidget(theme: Theme, width: number): string[] {
		const maxWidgetLines = getMaxWidgetLines();
		if (maxWidgetLines === 0) return [];

		const overlayTasks = this.selectVisibleTasks();
		if (overlayTasks.length === 0) return [];

		const truncate = (line: string): string => truncateToWidth(line, width, "…");
		const completedCount = overlayTasks.filter((t) => t.status === "completed").length;
		const totalCount = overlayTasks.length;
		const hasActive = overlayTasks.some((t) => t.status === "in_progress" || t.status === "pending");
		const showIds = overlayTasks.some((t) => t.blockedBy && t.blockedBy.length > 0);

		const headingColor = hasActive ? "accent" : "dim";
		const headingIcon = hasActive ? "●" : "○";
		const headingText = `Todos (${completedCount}/${totalCount})`;
		const heading = truncate(`${theme.fg(headingColor, headingIcon)} ${theme.fg(headingColor, headingText)}`);

		if (this.collapsed) {
			const key = resolveCollapseKey();
			const hint = key === COLLAPSE_KEY_OFF ? "collapsed" : `${key} to expand`;
			return [heading, truncate(`${theme.fg("dim", "└─")} ${theme.fg("dim", hint)}`), ""];
		}

		const lines: string[] = [heading];
		const bodyBudget = this.uiCtx?.getToolsExpanded?.() === true ? overlayTasks.length : maxWidgetLines - 1;
		const layout = selectOverlayLayout(overlayTasks, bodyBudget);
		for (const task of layout.visible) {
			lines.push(truncate(`${theme.fg("dim", "├─")} ${formatOverlayTaskLine(task, theme, showIds)}`));
		}

		if (layout.hiddenCompleted === 0 && layout.truncatedTail === 0) {
			const last = lines.length - 1;
			lines[last] = lines[last].replace("├─", "└─");
			lines.push("");
			return lines;
		}

		const totalHidden = layout.hiddenCompleted + layout.truncatedTail;
		const overflowParts: string[] = [];
		if (layout.hiddenCompleted > 0) {
			overflowParts.push(`${layout.hiddenCompleted} ${formatStatusLabel("completed")}`);
		}
		if (layout.truncatedTail > 0) {
			overflowParts.push(`${layout.truncatedTail} ${formatStatusLabel("pending")}`);
		}
		const summary =
			overflowParts.length > 0 ? `+${totalHidden} more (${overflowParts.join(", ")})` : `+${totalHidden} more`;
		lines.push(truncate(`${theme.fg("dim", "└─")} ${theme.fg("dim", summary)}`));
		lines.push("");
		return lines;
	}
}

export default function (pi: ExtensionAPI) {
	const initialContract = probeUpstreamContract();
	const overlay = new PatchedTodoOverlay(initialContract);
	let protoHook = initialContract.installed
		? installPrototypeWidgetHook(overlay)
		: { installed: false, uninstall: () => {} };

	pi.registerCommand(DIAGNOSTIC_COMMAND, {
		description: "Show rpiv-todo completed-hide patch status and upgrade compatibility checks",
		handler: async (_args, ctx) => {
			if (!ctx.hasUI) return;
			ctx.ui.notify(overlay.getDiagnostics(), "info");
		},
	});

	const handleRestore = (ctx: ExtensionContext, hideCompletedImmediately: boolean): void => {
		if (!overlay.getContract().installed) return;
		let id: string;
		let snapshot: TaskState;
		try {
			id = sid(ctx);
			snapshot = replayFromBranch(ctx, overlay.getContract());
		} catch (error) {
			if (!isStaleCtxError(error)) throw error;
			return;
		}
		if (id !== overlay.getActiveSessionId()) return;
		overlay.applyRestoredState(snapshot, hideCompletedImmediately);
	};

	pi.on("session_start", async (_event, ctx) => {
		// Re-probe on session_start so an in-place upgrade + /reload picks up the new version/contract.
		const contract = probeUpstreamContract();
		overlay.setContract(contract);
		if (!contract.installed) return;

		let id: string;
		let snapshot: TaskState;
		try {
			id = sid(ctx);
			snapshot = replayFromBranch(ctx, contract);
		} catch (error) {
			if (!isStaleCtxError(error)) throw error;
			return;
		}
		if (!ctx.hasUI) return;

		protoHook = installPrototypeWidgetHook(overlay);
		if (!overlay.claimForeground(id, ctx.ui, protoHook.installed)) return;
		overlay.setInAgentRun(false);
		overlay.applyRestoredState(snapshot, true);
		overlay.notifyCompatibilityWarningsIfNeeded();
	});

	pi.on("session_compact", async (_event, ctx) => {
		handleRestore(ctx, !overlay.isInAgentRun());
	});

	pi.on("session_tree", async (_event, ctx) => {
		handleRestore(ctx, true);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		let id: string;
		try {
			id = sid(ctx);
		} catch (error) {
			if (!isStaleCtxError(error)) throw error;
			id = "";
		}
		if (id === "" || id === overlay.getActiveSessionId()) {
			overlay.disposeForeground();
			protoHook.uninstall();
		}
	});

	pi.on("tool_execution_end", async (event, ctx) => {
		const contract = overlay.getContract();
		if (!contract.installed || event.toolName !== contract.toolName || event.isError) return;
		let id: string;
		try {
			id = sid(ctx);
		} catch (error) {
			if (!isStaleCtxError(error)) throw error;
			return;
		}
		if (id !== overlay.getActiveSessionId()) return;

		const details = (event.result as { details?: unknown } | undefined)?.details;
		const parsed = parseTaskSnapshot(details);
		if (parsed) {
			if (parsed.error) return;
			overlay.applyLiveState(parsed, parsed.action === "clear");
			return;
		}
		try {
			const replayed = replayFromBranch(ctx, contract);
			if (replayed.tasks.length > 0 || details === undefined) {
				overlay.applyLiveState(replayed);
			} else {
				overlay.reportRuntimeIncompatibility(
					`Unexpected "${contract.toolName}" tool details shape in @juicesharp/rpiv-todo@${contract.version ?? "unknown"}; snapshot could not be parsed.`,
					true,
				);
			}
		} catch (error) {
			if (!isStaleCtxError(error)) throw error;
		}
	});

	pi.on("agent_start", async (_event, ctx) => {
		if (!overlay.getContract().installed) return;
		let id: string;
		try {
			id = sid(ctx);
		} catch (error) {
			if (!isStaleCtxError(error)) throw error;
			return;
		}
		if (id !== overlay.getActiveSessionId()) return;
		overlay.setInAgentRun(true);
		// Safety net for any completed tasks recorded outside a normal agent_end cycle.
		overlay.hideCompletedTasks();
	});

	pi.on("agent_end", async (_event, ctx) => {
		if (!overlay.getContract().installed) return;
		let id: string;
		try {
			id = sid(ctx);
		} catch (error) {
			if (!isStaleCtxError(error)) throw error;
			return;
		}
		if (id !== overlay.getActiveSessionId()) return;
		overlay.setInAgentRun(false);
		// Fold/hide completed tasks immediately after the agent run completes.
		overlay.hideCompletedTasks();
	});
}
