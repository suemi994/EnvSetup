/**
 * pi-rewind-manual-checkpoint — Rewires `@ayulab/pi-rewind`'s `/checkpoint` command:
 *
 * - `/checkpoint [label]` creates a manual rewindable checkpoint in the active
 *   session's `pi-rewind` checkpoint storage (works even when
 *   `ayu.checkpoint.autoCheckpoint` is `false`).
 * - `/checkpoints` preserves `pi-rewind`'s original checkpoint storage manager.
 * - If `@ayulab/pi-rewind` is not loaded (or has no `checkpoint` command), this
 *   extension does nothing at all.
 */

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
    ExtensionRunner,
    type ExtensionAPI,
    type ExtensionCommandContext,
    type RegisteredCommand,
} from "@earendil-works/pi-coding-agent";

const PATCH_SYMBOL = Symbol.for("suemi.pi.rewindManualCheckpointPatch.v1");

interface FileChange {
    path: string;
    added: number;
    removed: number;
}

interface CheckpointEntryV2 {
    v: 2;
    kind: "checkpoint";
    turnId: string;
    userEntryId: string;
    beforeCommit: string;
    afterCommit: string;
    prompt: string;
    fileCount: number;
    fileChanges: FileChange[];
    createdAt: string;
}

interface CheckpointRepo {
    setMaxFileBytes(bytes: number | undefined): void;
    withLock<T>(fn: () => Promise<T>): Promise<T>;
    ensureReady(excludePatterns: string[]): Promise<void>;
    stageAll(): Promise<void>;
    diffAgainst(commitHash: string): Promise<string>;
    checkpoint(entryId: string): Promise<string>;
    checkpointStaged(entryId: string): Promise<string>;
}

interface CheckpointConfig {
    enabled: boolean;
    autoCheckpoint: boolean;
    exclude: string[];
    maxFileMB?: number;
}

interface CheckpointStorageManifest {
    version: number;
    sessionId: string;
    sessionFile: string;
    cwd: string;
    firstUserMessage: string;
    createdAt: string;
    updatedAt: string;
}

interface PiCheckpointEngine {
    loadConfig(settings: Record<string, unknown>): CheckpointConfig;
    getRepoDir(sessionFile: string): string;
    readCheckpointStorageManifest(repoDir: string): Promise<CheckpointStorageManifest | undefined>;
    writeCheckpointStorageManifest(repoDir: string, manifest: CheckpointStorageManifest): Promise<void>;
    createDefaultRepoProvider(): unknown;
    bindSessionRepo(
        sessionId: string,
        sessionFile: string | undefined,
        cwd: string,
        repos: unknown,
        options?: { exclude?: string[] },
    ): Promise<CheckpointRepo | undefined>;
    parseDiffStats(stdout: string): FileChange[];
    getCheckpointEntries(entries: unknown[]): CheckpointEntryV2[];
    errorMessage(err: unknown): string;
}

interface LoadedExtensionLike {
    path: string;
    commands: Map<string, RegisteredCommand>;
}

interface ExtensionRunnerLike {
    extensions: LoadedExtensionLike[];
    resolveRegisteredCommands(): unknown[];
}

interface ActiveInstance {
    api: ExtensionAPI;
    engineCache: Map<string, Promise<PiCheckpointEngine>>;
    reposByEnginePath: Map<string, unknown>;
}

interface PatchState {
    originalResolve: (this: ExtensionRunnerLike) => unknown[];
    rewrittenRunners: WeakSet<object>;
    currentInstance: ActiveInstance | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUserMessageEntry(
    entry: unknown,
): entry is { id: string; type: "message"; message: { role: "user"; content: unknown } } {
    if (!isRecord(entry) || typeof entry.id !== "string" || entry.type !== "message") {
        return false;
    }
    if (!isRecord(entry.message)) {
        return false;
    }
    return entry.message.role === "user";
}

function extractPromptText(entry: { message: { content: unknown } }): string {
    const content = entry.message.content;
    if (typeof content === "string") {
        return content;
    }
    if (Array.isArray(content)) {
        const parts: string[] = [];
        for (const block of content) {
            if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
                parts.push(block.text);
            }
        }
        if (parts.length > 0) {
            return parts.join(" ");
        }
    }
    return "[message]";
}

function normalizeTitle(prompt: string | undefined): string {
    const collapsed = prompt?.replace(/\s+/g, " ").trim() ?? "";
    return collapsed.length > 0 ? collapsed : "Untitled session";
}

function mergeSettingsRecords(
    base: Record<string, unknown>,
    override: Record<string, unknown>,
): Record<string, unknown> {
    const merged: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(override)) {
        const existing = merged[key];
        if (isRecord(existing) && isRecord(value)) {
            merged[key] = mergeSettingsRecords(existing, value);
        } else {
            merged[key] = value;
        }
    }
    return merged;
}

async function readSettingsRecord(configDir: string): Promise<Record<string, unknown>> {
    try {
        const raw = await readFile(path.join(configDir, "settings.json"), "utf8");
        const parsed: unknown = JSON.parse(raw);
        return isRecord(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

function toMaxFileBytes(config: CheckpointConfig): number | undefined {
    if (typeof config.maxFileMB !== "number") {
        return undefined;
    }
    return Math.max(1, Math.floor(config.maxFileMB * 1024 * 1024));
}

function isPiRewindExtension(ext: LoadedExtensionLike): boolean {
    if (!ext.commands.has("checkpoint")) {
        return false;
    }
    if (ext.commands.has("rewind")) {
        return true;
    }
    const normalizedPath = ext.path.replace(/\\/g, "/").toLowerCase();
    return normalizedPath.includes("/pi-rewind/") || normalizedPath.includes("pi-rewind");
}

function isThisExtension(ext: LoadedExtensionLike): boolean {
    const normalizedPath = ext.path.replace(/\\/g, "/");
    return normalizedPath.endsWith("/pi-rewind-manual-checkpoint.ts") ||
        normalizedPath.endsWith("/pi-rewind-manual-checkpoint.js");
}

async function loadCheckpointEngine(
    instance: ActiveInstance,
    rewindExtensionPath: string,
): Promise<PiCheckpointEngine> {
    const enginePath = path.join(path.dirname(rewindExtensionPath), "@ayulab__pi-checkpoint.js");
    let pending = instance.engineCache.get(enginePath);
    if (!pending) {
        pending = import(pathToFileURL(enginePath).href).then((mod: Record<string, unknown>) => {
            const engine: PiCheckpointEngine = {
                loadConfig: mod.g as PiCheckpointEngine["loadConfig"],
                getRepoDir: mod.h as PiCheckpointEngine["getRepoDir"],
                readCheckpointStorageManifest: mod.i as PiCheckpointEngine["readCheckpointStorageManifest"],
                writeCheckpointStorageManifest: mod.a as PiCheckpointEngine["writeCheckpointStorageManifest"],
                createDefaultRepoProvider: mod.l as PiCheckpointEngine["createDefaultRepoProvider"],
                bindSessionRepo: mod.o as PiCheckpointEngine["bindSessionRepo"],
                parseDiffStats: mod.m as PiCheckpointEngine["parseDiffStats"],
                getCheckpointEntries: mod.p as PiCheckpointEngine["getCheckpointEntries"],
                errorMessage: mod._ as PiCheckpointEngine["errorMessage"],
            };
            const requiredFns: Array<keyof PiCheckpointEngine> = [
                "loadConfig",
                "getRepoDir",
                "readCheckpointStorageManifest",
                "writeCheckpointStorageManifest",
                "createDefaultRepoProvider",
                "bindSessionRepo",
                "parseDiffStats",
                "getCheckpointEntries",
                "errorMessage",
            ];
            for (const key of requiredFns) {
                if (typeof engine[key] !== "function") {
                    throw new Error(`Incompatible @ayulab/pi-rewind checkpoint engine (missing ${key})`);
                }
            }
            return engine;
        });
        instance.engineCache.set(enginePath, pending);
    }
    try {
        return await pending;
    } catch (err) {
        instance.engineCache.delete(enginePath);
        throw err;
    }
}

export async function createManualCheckpoint(
    api: ExtensionAPI,
    ctx: ExtensionCommandContext,
    args: string,
    engine: PiCheckpointEngine,
    repos: unknown,
): Promise<void> {
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (!sessionFile) {
        ctx.ui.notify("Cannot create checkpoint without a persisted session file", "warning");
        return;
    }

    const branch = ctx.sessionManager.getBranch();
    const userEntries = branch.filter(isUserMessageEntry);
    const lastUser = userEntries.at(-1);
    if (!lastUser) {
        ctx.ui.notify("Send at least one message before creating a checkpoint", "warning");
        return;
    }

    const allEntries = ctx.sessionManager.getEntries();
    const branchUserIds = new Set(userEntries.map((entry) => entry.id));
    const branchCheckpoints = engine
        .getCheckpointEntries(allEntries)
        .filter((cp) => branchUserIds.has(cp.userEntryId));

    const existingForTurn = branchCheckpoints.find((cp) => cp.userEntryId === lastUser.id);
    if (existingForTurn) {
        ctx.ui.notify(
            `Current turn already has a checkpoint (${existingForTurn.beforeCommit.slice(0, 7)}). Send a new message before creating another checkpoint.`,
            "warning",
        );
        return;
    }

    const sessionId = ctx.sessionManager.getSessionId();
    const userSettings = await readSettingsRecord(path.join(os.homedir(), ".pi", "agent"));
    const projectSettings = await readSettingsRecord(path.join(ctx.cwd, ".pi"));
    const config = engine.loadConfig(mergeSettingsRecords(userSettings, projectSettings));

    const prevCommit = branchCheckpoints.at(-1)?.afterCommit;

    let commitHash: string;
    let parsedChanges: FileChange[];
    try {
        const repo = await engine.bindSessionRepo(sessionId, sessionFile, ctx.cwd, repos, {
            exclude: config.exclude,
        });
        if (!repo) {
            ctx.ui.notify("Failed to initialize checkpoint storage for this session", "error");
            return;
        }
        repo.setMaxFileBytes(toMaxFileBytes(config));

        const result = await repo.withLock(async () => {
            await repo.ensureReady(config.exclude);
            if (prevCommit) {
                await repo.stageAll();
                const changes = engine.parseDiffStats(await repo.diffAgainst(prevCommit));
                const nextCommit = changes.length > 0
                    ? await repo.checkpointStaged(lastUser.id)
                    : prevCommit;
                return { commitHash: nextCommit, changes };
            }
            const baselineCommit = await repo.checkpoint(lastUser.id);
            return { commitHash: baselineCommit, changes: [] as FileChange[] };
        });

        commitHash = result.commitHash;
        parsedChanges = result.changes;
    } catch (err) {
        ctx.ui.notify(`Manual checkpoint failed: ${engine.errorMessage(err)}`, "error");
        return;
    }

    const label = args.trim();
    const fallbackPrompt = extractPromptText(lastUser);
    const prompt = label ? `[checkpoint] ${label}` : `[checkpoint] ${fallbackPrompt}`;

    // pi-rewind only enables "Restore code" in /rewind when at least one checkpoint
    // from the selected turn onward has fileCount > 0 || fileChanges.length > 0.
    // Recording a synthetic snapshot marker when there is no diff against a prior
    // checkpoint keeps single/baseline manual checkpoints code-restorable in /rewind.
    const recordedChanges: FileChange[] = parsedChanges.length > 0
        ? parsedChanges
        : [{ path: "(manual snapshot)", added: 0, removed: 0 }];

    const entry: CheckpointEntryV2 = {
        v: 2,
        kind: "checkpoint",
        turnId: randomUUID(),
        userEntryId: lastUser.id,
        beforeCommit: commitHash,
        afterCommit: commitHash,
        prompt,
        fileCount: recordedChanges.length,
        fileChanges: recordedChanges,
        createdAt: new Date().toISOString(),
    };

    api.appendEntry("pi-checkpoint", entry);

    try {
        const repoDir = engine.getRepoDir(sessionFile);
        const existingManifest = await engine.readCheckpointStorageManifest(repoDir);
        const now = new Date().toISOString();
        const firstUser = allEntries.find(isUserMessageEntry);
        await engine.writeCheckpointStorageManifest(repoDir, {
            version: 1,
            sessionId,
            sessionFile,
            cwd: ctx.cwd,
            firstUserMessage: normalizeTitle(
                existingManifest?.firstUserMessage ||
                    (firstUser ? extractPromptText(firstUser) : undefined) ||
                    prompt,
            ),
            createdAt: existingManifest?.createdAt ?? now,
            updatedAt: now,
        });
    } catch {
        // Non-fatal: the git snapshot and session entry are already persisted.
    }

    const shortHash = commitHash.slice(0, 7);
    if (prevCommit && parsedChanges.length > 0) {
        ctx.ui.notify(
            `Checkpoint saved (${shortHash}, ${parsedChanges.length} file${parsedChanges.length === 1 ? "" : "s"} changed)`,
            "info",
        );
    } else if (prevCommit) {
        ctx.ui.notify(`Checkpoint saved (${shortHash}, no file changes since last checkpoint)`, "info");
    } else {
        ctx.ui.notify(`Checkpoint saved (${shortHash}, baseline snapshot)`, "info");
    }
}

export function rewriteRewindCommandsOnRunner(
    runner: ExtensionRunnerLike,
    instance: ActiveInstance,
): boolean {
    const rewindExt = runner.extensions.find(isPiRewindExtension);
    if (!rewindExt) {
        return false;
    }

    const originalCheckpoint = rewindExt.commands.get("checkpoint");
    if (!originalCheckpoint) {
        return false;
    }

    const rewindPath = rewindExt.path;

    if (!rewindExt.commands.has("checkpoints")) {
        rewindExt.commands.set("checkpoints", {
            ...originalCheckpoint,
            name: "checkpoints",
            description: originalCheckpoint.description || "Manage checkpoint storage for the current directory",
        });
    }

    rewindExt.commands.set("checkpoint", {
        ...originalCheckpoint,
        name: "checkpoint",
        description: "Create a manual checkpoint for /rewind (optional label)",
        handler: async (args, ctx) => {
            try {
                const engine = await loadCheckpointEngine(instance, rewindPath);
                let repos = instance.reposByEnginePath.get(rewindPath);
                if (!repos) {
                    repos = engine.createDefaultRepoProvider();
                    instance.reposByEnginePath.set(rewindPath, repos);
                }
                await createManualCheckpoint(instance.api, ctx, args, engine, repos);
            } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                ctx.ui.notify(`Manual checkpoint failed: ${message}`, "error");
            }
        },
    });

    return true;
}

function ensureRunnerPatched(): PatchState {
    const globalObj = globalThis as Record<PropertyKey, unknown>;
    const existing = globalObj[PATCH_SYMBOL] as PatchState | undefined;
    if (existing) {
        return existing;
    }

    const proto = ExtensionRunner.prototype as unknown as ExtensionRunnerLike;
    const originalResolve = proto.resolveRegisteredCommands;
    const state: PatchState = {
        originalResolve,
        rewrittenRunners: new WeakSet<object>(),
        currentInstance: undefined,
    };

    proto.resolveRegisteredCommands = function patchedResolveRegisteredCommands(this: ExtensionRunnerLike) {
        const instance = state.currentInstance;
        if (instance && !state.rewrittenRunners.has(this)) {
            state.rewrittenRunners.add(this);
            // Only rewrite when this extension is actually loaded in this runner
            // (so disabling it and running /reload leaves pi-rewind untouched).
            if (Array.isArray(this.extensions) && this.extensions.some(isThisExtension)) {
                rewriteRewindCommandsOnRunner(this, instance);
            }
        }
        return state.originalResolve.call(this);
    };

    globalObj[PATCH_SYMBOL] = state;
    return state;
}

export default function piRewindManualCheckpointExtension(pi: ExtensionAPI) {
    const state = ensureRunnerPatched();
    state.currentInstance = {
        api: pi,
        engineCache: new Map(),
        reposByEnginePath: new Map(),
    };
}
