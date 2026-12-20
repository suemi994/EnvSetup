/**
 * instant-steer — AGY-style Alt+M immediate interrupt & send for Pi.
 *
 * Preserves Pi's native shortcuts:
 * - Enter (while running): soft steer after current turn/tool batch completes
 * - Alt+Enter (while running): follow-up after the full agent run completes
 *
 * Adds Alt+M:
 * - While running: immediately aborts the active LLM stream / tool execution and
 *   delivers the current editor message as soon as the run settles. If the editor
 *   is empty but messages are already queued, aborts and promotes the queued
 *   message(s) to send immediately.
 * - While idle: sends the current editor message immediately.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const STATUS_KEY = "instant-steer";
const FALLBACK_POLL_MS = 100;
const FALLBACK_TIMEOUT_MS = 5000;

export default function instantSteerExtension(pi: ExtensionAPI) {
    let pendingText: string | undefined;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let deadlineAt = 0;

    function clearFallbackTimer(): void {
        if (pollTimer !== undefined) {
            clearInterval(pollTimer);
            pollTimer = undefined;
        }
        deadlineAt = 0;
    }

    function clearPending(ctx?: ExtensionContext): void {
        pendingText = undefined;
        clearFallbackTimer();
        ctx?.ui.setStatus(STATUS_KEY, undefined);
    }

    function restoreTextToEditor(ctx: ExtensionContext, text: string): void {
        const current = ctx.ui.getEditorText().trim();
        const merged = current ? `${text}\n\n${current}` : text;
        ctx.ui.setEditorText(merged);
    }

    function flushPending(ctx: ExtensionContext): boolean {
        if (!pendingText) {
            return false;
        }
        const text = pendingText;
        clearPending(ctx);
        pi.sendUserMessage(text, { expandPromptTemplates: true });
        return true;
    }

    function scheduleFallbackFlush(ctx: ExtensionContext): void {
        clearFallbackTimer();
        deadlineAt = Date.now() + FALLBACK_TIMEOUT_MS;
        pollTimer = setInterval(() => {
            if (!pendingText) {
                clearFallbackTimer();
                return;
            }
            if (ctx.isIdle()) {
                flushPending(ctx);
                return;
            }
            if (Date.now() >= deadlineAt) {
                const unsent = pendingText;
                clearPending(ctx);
                if (unsent) {
                    restoreTextToEditor(ctx, unsent);
                }
                ctx.ui.notify("Interrupt timed out; message restored to editor", "warning");
            }
        }, FALLBACK_POLL_MS);
        pollTimer.unref?.();
    }

    function enqueueImmediate(ctx: ExtensionContext, text: string): void {
        pendingText = pendingText ? `${pendingText}\n\n${text}` : text;
        ctx.ui.setStatus(STATUS_KEY, "⚡ Interrupting to send...");
    }

    pi.registerShortcut("alt+m", {
        description: "Interrupt current run and send editor message immediately",
        handler: async (ctx) => {
            const editorText = ctx.ui.getEditorText().trim();

            if (editorText.startsWith("!")) {
                ctx.ui.notify("Use Enter to run shell (!) commands", "info");
                return;
            }

            // Idle path: send immediately without aborting anything.
            if (ctx.isIdle()) {
                if (!editorText) {
                    ctx.ui.notify("Nothing to send", "info");
                    return;
                }
                ctx.ui.setEditorText("");
                pi.sendUserMessage(editorText, { expandPromptTemplates: true });
                return;
            }

            // Running path with text in editor:
            // Clear editor first so ctx.abort()'s restoreQueuedMessagesToEditor()
            // preserves any previously queued messages without mixing them with
            // the urgent message we are sending now.
            if (editorText) {
                ctx.ui.setEditorText("");
                enqueueImmediate(ctx, editorText);
                ctx.abort();
                if (ctx.isIdle()) {
                    flushPending(ctx);
                } else {
                    scheduleFallbackFlush(ctx);
                }
                return;
            }

            // Running path with empty editor, but queued steer/follow-up messages exist:
            // ctx.abort() synchronously moves queued messages into the editor;
            // promote them for immediate delivery once the aborted run settles.
            if (ctx.hasPendingMessages()) {
                ctx.abort();
                const promoted = ctx.ui.getEditorText().trim();
                if (!promoted) {
                    return;
                }
                ctx.ui.setEditorText("");
                enqueueImmediate(ctx, promoted);
                if (ctx.isIdle()) {
                    flushPending(ctx);
                } else {
                    scheduleFallbackFlush(ctx);
                }
                return;
            }

            ctx.ui.notify("Nothing to send (editor and queue are empty)", "info");
        },
    });

    pi.on("agent_settled", (_event, ctx) => {
        if (pendingText) {
            flushPending(ctx);
        }
    });

    pi.on("session_compact", (_event, ctx) => {
        if (pendingText && ctx.isIdle()) {
            flushPending(ctx);
        }
    });

    pi.on("session_switch", (_event, ctx) => {
        clearPending(ctx);
    });

    pi.on("session_fork", (_event, ctx) => {
        clearPending(ctx);
    });

    pi.on("session_shutdown", (_event, ctx) => {
        clearPending(ctx);
    });
}
