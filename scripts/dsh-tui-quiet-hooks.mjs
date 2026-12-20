import * as nodeModule from 'node:module';

const translatorPath =
    '/node_modules/@deepseek-harness-tui/dsh-tui/lib/types/backends/codex/translate/live.js';
const commandsPath =
    '/node_modules/@deepseek-harness-tui/dsh-tui/lib/types/backends/codex/session/commands.js';
const sessionPath =
    '/node_modules/@deepseek-harness-tui/dsh-tui/lib/types/backends/codex/session/session.js';
const backendPath =
    '/node_modules/@deepseek-harness-tui/dsh-tui/lib/types/backends/codex/backend.js';

// Reuse the native daemon transport without injecting credentials into its shared process.
const codexDaemonEdits = [
    [
        'const credential = launch.provider === undefined ? host.oauthCredential?.(CODEX_OAUTH_PROVIDER) : undefined;',
        "const useNativeDaemon = env.DSH_TUI_CODEX_DAEMON === '1' && launch.provider === undefined;\n    const credential = !useNativeDaemon && launch.provider === undefined ? host.oauthCredential?.(CODEX_OAUTH_PROVIDER) : undefined;",
    ],
    [
        "args: ['app-server', ...launch.args]",
        "args: useNativeDaemon ? ['app-server', 'proxy'] : ['app-server', ...launch.args]",
    ],
    [
        'if (launch.provider === undefined) {',
        'if (!useNativeDaemon && launch.provider === undefined) {',
    ],
    [
        "const rejoinNativeDaemon = target.kind !== 'resume' ? undefined",
        "const rejoinNativeDaemon = useNativeDaemon || target.kind !== 'resume' ? undefined",
    ],
];
// Keep the version check and /doctor details, but skip the startup notice.
const startupVersionNotice = [
    '    if (drift !== undefined)',
    "        emit([{ type: 'notice', level: 'warning', key: 'codex-drift', text: codexText('codex-version-drift', { version: drift, validated: VALIDATED_CODEX_VERSIONS.join(', ') }) }]);",
    '',
].join('\n');
const hookHandlerStart = [
    '            case NOTIFY.hookStarted:',
    '            case NOTIFY.hookCompleted: {',
    '                const run = rec(params.run);',
    "                const id = str(run?.id) ?? '';",
    "                const event = str(run?.eventName) ?? str(params.eventName) ?? '';",
    '                const status = str(run?.status);',
].join('\n');

const filter = [
    "                if (method === NOTIFY.hookStarted || status === 'completed') {",
    '                    return out;',
    '                }',
].join('\n');
const original = `${hookHandlerStart}\n                const duration = num(run?.durationMs);`;
const replacement = `${hookHandlerStart}\n${filter}\n                const duration = num(run?.durationMs);`;

// Keep the qualified name for Codex's skill mention and expose a slash-safe alias.
const skillCommandEdits = [
    [
        'const key = name?.toLowerCase();',
        "const commandName = name === 'resume-from:resume-from' ? 'resume-from' : name;\n                const key = commandName?.toLowerCase();",
    ],
    ['.test(name) || reserved.has(key)', '.test(commandName) || reserved.has(key)'],
    ['return [skill];', 'return [{ ...skill, commandName }];'],
    ['name: str(skill.name), description:', 'name: str(skill.commandName), description:'],
    ['str(row.name)?.toLowerCase() === name', 'str(row.commandName)?.toLowerCase() === name'],
];

// A thread this process opened but nobody typed into is the leftover of a launch (or
// `/new`) the user abandoned. Codex persists it during thread teardown — sometimes
// without ever materializing a rollout — so it reappears in every /resume list as an
// empty session titled after its directory, and `/resume` cannot tell it apart from a
// real conversation. Archive it at dispose, exactly like Ctrl+D deletes one.
//
// Two independent gates, both required: the session never emitted a `user.message`,
// and Codex itself reports no preview text for the thread (the durable record of a
// first user message). An in-flight or already-answered message therefore can never be
// archived; an unreadable thread state keeps the thread instead of risking it.
const emptyThreadFlag = [
    '    let disposing = false;',
    '    let sawUserMessage = false;',
    '    let disposePromise;',
].join('\n');
const emptyThreadTrack = [
    '        for (const event of events) {',
    "            if (event.type === 'user.message')",
    '                sawUserMessage = true;',
    "            if (event.type === 'session.status' && event.status !== 'disposed' && !disposing)",
    '                status = event.status;',
    '        }',
].join('\n');
const emptyThreadArchive = [
    '                catch (error) {',
    '                    debug(`codex: unsubscribe failed (${errorText(error)})`);',
    '                }',
    '                if (materialized === true && sawUserMessage === false && deps.target?.kind === \'create\') {',
    '                    let empty = false;',
    '                    try {',
    '                        const record = rec(rec(await hub.call(CLIENT.threadRead, { threadId, includeTurns: false }, { timeoutMs: 5000 }))?.thread);',
    "                        empty = (text(record?.preview) ?? '') === '' && (text(record?.name) ?? '') === '';",
    '                    }',
    '                    catch (error) {',
    '                        debug(`codex: empty-thread check failed (${errorText(error)})`);',
    '                    }',
    '                    if (empty) {',
    '                        try {',
    '                            await hub.call(CLIENT.threadArchive, { threadId }, { timeoutMs: 5000 });',
    "                            debug('codex: archived a thread that never received input');",
    '                        }',
    '                        catch (error) {',
    '                            debug(`codex: empty-thread archive failed (${errorText(error)})`);',
    '                        }',
    '                    }',
    '                }',
].join('\n');
// Lazy materialization: a new session opens on an EPHEMERAL thread. Codex keeps it in
// memory (no rollout, no `threads` row, never listed), yet the id is real, so the UI and
// every `/model`, `/effort`, `/mode` read work exactly as before. The first submitted
// prompt replaces it with a persisted thread carrying the settings chosen so far —
// so a launch (or `/new`) the user walked away from leaves nothing on disk at all.
const lazyThreadStart = [
    '            response = rec(await hub.call(CLIENT.threadStart, {',
    '                cwd: deps.cwd,',
    '                ...startOverrides,',
    '                ephemeral: true,',
    '            })) ?? {};',
].join('\n');
const lazyThreadState = [
    '    let threadId = opened.threadId;',
    "    let materialized = deps.target.kind === 'resume';",
    '    let materializing;',
].join('\n');
const lazyMaterialize = [
    '    /** Replace the placeholder thread with a persisted one on the first prompt. */',
    '    const ensureRealThread = () => {',
    '        if (materialized)',
    '            return Promise.resolve();',
    '        materializing ??= (async () => {',
    '            const answer = rec(await hub.call(CLIENT.threadStart, {',
    '                cwd: opened.cwd,',
    '                ...resumeOverrides(),',
    '                ...(rec(settings.collaborationMode) === undefined ? {} : { collaborationMode: settings.collaborationMode }),',
    '            })) ?? {};',
    '            const next = openedThread(answer, opened.cwd);',
    "            if (next.threadId === '')",
    "                throw new Error(codexText('codex-open-failed', { err: 'no thread id' }));",
    '            const placeholder = threadId;',
    '            threadId = next.threadId;',
    '            materialized = true;',
    '            ref = { backendId: CODEX_BACKEND_ID, sessionId: threadId };',
    '            settings.modeId = next.modeId;',
    '            settings.permissionMode = next.permissionMode;',
    '            settings.approvalPolicy = next.approvalPolicy;',
    '            settings.sandboxPolicy = next.sandboxPolicy;',
    '            settings.collaborationMode = next.collaborationMode;',
    "            if (next.model !== '')",
    '                settings.model = next.model;',
    '            if (next.effort !== null)',
    '                settings.effort = next.effort;',
    '            detach?.();',
    '            detach = hub.attach(threadId, sink);',
    '            emit([',
    "                { type: 'session.ready', sessionId: threadId, cwd: opened.cwd, model: settings.model, ...(next.provider === '' ? {} : { provider: next.provider }), permissionMode: settings.permissionMode, ...(settings.effort === null ? {} : { effort: settings.effort }) },",
    "                { type: 'mode.changed', modeId: settings.modeId },",
    '            ]);',
    '            try {',
    '                await hub.call(CLIENT.threadUnsubscribe, { threadId: placeholder }, { timeoutMs: 5000 });',
    '            }',
    '            catch (error) {',
    '                debug(`codex: placeholder thread release failed (${errorText(error)})`);',
    '            }',
    '            // The mount ledger was claimed for the placeholder id at open; publish the',
    '            // real one, or another TUI could mount this thread while it is being driven.',
    '            try {',
    "                const mounts = await import('../../../sessionMounts.js');",
    '                const reserved = await mounts.reserveNewSession(`${CODEX_BACKEND_ID}:${threadId}`);',
    '                reserved.reservation?.settle?.();',
    '                mounts.releaseMount(`${CODEX_BACKEND_ID}:${placeholder}`);',
    '            }',
    '            catch (error) {',
    '                debug(`codex: mount ledger update failed (${errorText(error)})`);',
    '            }',
    '            void Promise.resolve().then(() => tasks.refresh()).catch(() => undefined);',
    '        })().catch(error => {',
    '            materializing = undefined;',
    '            throw error;',
    '        });',
    '        return materializing;',
    '    };',
].join('\n');
const lazyThreadPromptsOnly = [
    '            planReview.withdraw();',
    '            return commands.submit(next, placement).then(result => result ?? ensureRealThread().then(() => input.submit(next, placement)));',
].join('\n');
const lazyThreadEdits = [
    [
        [
            '            response = rec(await hub.call(CLIENT.threadStart, {',
            '                cwd: deps.cwd,',
            '                ...startOverrides,',
            '            })) ?? {};',
        ].join('\n'),
        lazyThreadStart,
    ],
    ['    let threadId = opened.threadId;', lazyThreadState],
    ['    let ref = { backendId: CODEX_BACKEND_ID, sessionId: threadId };', lazyMaterialize + '\n    let ref = { backendId: CODEX_BACKEND_ID, sessionId: threadId };'],
    [
        [
            '            planReview.withdraw();',
            '            return commands.submit(next, placement).then(result => result ?? input.submit(next, placement));',
        ].join('\n'),
        lazyThreadPromptsOnly,
    ],
];

const emptyThreadEdits = [
    ['    let disposing = false;\n    let disposePromise;', emptyThreadFlag],
    [
        [
            '        for (const event of events) {',
            "            if (event.type === 'session.status' && event.status !== 'disposed' && !disposing)",
            '                status = event.status;',
            '        }',
        ].join('\n'),
        emptyThreadTrack,
    ],
    [
        [
            '                catch (error) {',
            '                    debug(`codex: unsubscribe failed (${errorText(error)})`);',
            '                }',
        ].join('\n'),
        emptyThreadArchive,
    ],
];

const sourceEdits = [
    [sessionPath, [[startupVersionNotice, ''], ...lazyThreadEdits, ...emptyThreadEdits]],
    [commandsPath, skillCommandEdits],
    [translatorPath, [[original, replacement]]],
];
if (process.env.DSH_TUI_CODEX_DAEMON === '1') {
    sourceEdits.push([backendPath, codexDaemonEdits]);
}

// Injected into the Codex bundle. Keep this helper independent of preload scope.
async function resumeModel(thread, preferred) {
    const model = thread?.model;
    // Older dst resumes wrote the global preference into the index before
    // submitting a turn. The last CLI turn still has the exact model ID.
    // A resume also changes the recorded source from cli to vscode.
    if (!thread?.path || (model && model !== preferred)) return model;
    const { open } = await import('node:fs/promises');
    const file = await open(thread.path, 'r');
    try {
        const { size } = await file.stat();
        const tail = Buffer.alloc(Math.min(size, 1024 * 1024));
        const { bytesRead } = await file.read(tail, 0, tail.length, size - tail.length);
        const lines = tail.toString('utf8', 0, bytesRead).split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
            if (!lines[i].startsWith('{') || !lines[i].includes('"turn_context"')) continue;
            const event = JSON.parse(lines[i]);
            if (event.type === 'turn_context') return event.payload?.model || model;
        }
    } finally {
        await file.close();
    }
    return model;
}

// Standalone releases execute the hashed bundle. lib/types is only used by older hosts.
const bundleRoot = '/@deepseek-harness-tui/dsh-tui/lib/bundle/';
const bundledCodex = [
    ['detach = hub.attach(deps.target.sessionId, holding);',
        `if (!deps.channels?.active()) {
        delete startOverrides.model;
        try {
          const { thread } = await hub.call(CLIENT.threadRead, { threadId: deps.target.sessionId, includeTurns: false }, { timeoutMs: 5000 });
          if (thread?.model) startOverrides.model = thread.model;
          const recorded = await (${resumeModel.toString()})(thread, prefs.model);
          if (typeof recorded === "string" && recorded) startOverrides.model = recorded;
        } catch {
          debug("codex: could not recover resume model, using server metadata");
        }
      }
      detach = hub.attach(deps.target.sessionId, holding);`],
    ['case NOTIFY.hookCompleted: {\n        const run = rec(params.run);',
        `case NOTIFY.hookCompleted: {
        const run = rec(params.run);
        if (method === NOTIFY.hookStarted || !["failed", "blocked"].includes(run?.status)) return out;`],
    // Codex workspace discovery needs an explicit HTTPS proxy on some networks.
    // Respect existing protocol-specific settings and the user's NO_PROXY list.
    ['env: buildCodexEnv(env, launch.env),', `env: (() => {
      const serverEnv = buildCodexEnv(env, launch.env);
      const proxy = serverEnv.all_proxy ?? serverEnv.ALL_PROXY;
      if (launch.provider === void 0 && serverEnv.HTTPS_PROXY == null && serverEnv.https_proxy == null && /^https?:/i.test(proxy)) {
        serverEnv.HTTPS_PROXY = proxy;
      }
      return serverEnv;
    })(),`],
    ['case "hookPrompt": {\n      if (phase !== "started") return out;',
        'case "hookPrompt": {\n      if (phase !== "started" || process.env.DSH_TUI_SHOW_HOOK_PROMPTS !== "1") return out;'],
    ['if (drift !== void 0) emit([{ type: "notice", level: "warning", key: "codex-drift", text: codexText("codex-version-drift", { version: drift, validated: VALIDATED_CODEX_VERSIONS.join(", ") }) }]);', ''],
];
const bundledDaemon = [
    ['const credential = launch.provider === void 0 ? host.oauthCredential?.(CODEX_OAUTH_PROVIDER) : void 0;',
        `const useNativeDaemon = env.DSH_TUI_CODEX_DAEMON === "1" && launch.provider === void 0;
  const credential = !useNativeDaemon && launch.provider === void 0 ? host.oauthCredential?.(CODEX_OAUTH_PROVIDER) : void 0;`],
    ['args: ["app-server", ...launch.args]', 'args: useNativeDaemon ? ["app-server", "proxy"] : ["app-server", ...launch.args]'],
    ['if (launch.provider === void 0) {', 'if (!useNativeDaemon && launch.provider === void 0) {'],
    ['const rejoinNativeDaemon = target.kind !== "resume"', 'const rejoinNativeDaemon = useNativeDaemon || target.kind !== "resume"'],
    // Only retry the initial handshake, never a submitted turn.
    ['await hub.ready;\n    let locationKnown = true;',
        `try {
      await hub.ready;
    } catch (error) {
      if (!useNativeDaemon) throw error;
      release();
      host.debug("codex: daemon unavailable, using a private app-server");
      return prepareCodexRuntime(target, host, { ...options, env: { ...env, DSH_TUI_CODEX_DAEMON: "0" } });
    }
    let locationKnown = true;`],
];
// Injected into the Codex bundle. Keep this helper independent of preload scope.
async function codexContextUsage({ hub, CLIENT, cwd, threadId, context, debug }) {
    const fallback = { ...context, categories: [] };
    try {
        const estimateTokens = text => Math.max(1, Math.ceil(String(text || '').length / 4));
        const asRecord = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : undefined);
        const asArray = value => (Array.isArray(value) ? value : []);
        const callOptional = async (method, params) => {
            if (!method || typeof hub?.call !== 'function') return undefined;
            try {
                return await hub.call(method, params, { timeoutMs: 3000 });
            } catch (error) {
                debug?.(`codex: context ${method} unavailable (${error instanceof Error ? error.message : String(error)})`);
                return undefined;
            }
        };

        const loadFiles = async config => {
            if (typeof cwd !== 'string' || cwd === '') return [];
            const maxBytes = typeof config?.project_doc_max_bytes === 'number' && Number.isFinite(config.project_doc_max_bytes)
                ? config.project_doc_max_bytes : 32768;
            if (maxBytes <= 0) return [];
            const rootMarkers = asArray(config?.project_root_markers).filter(item => typeof item === 'string' && item !== '');
            const markers = rootMarkers.length > 0 ? rootMarkers : ['.git'];
            const extraNames = asArray(config?.project_doc_fallback_filenames).filter(item => typeof item === 'string' && item !== '');
            const projectNames = [...new Set(['AGENTS.override.md', 'AGENTS.md', ...extraNames])];
            const globalNames = ['AGENTS.override.md', 'AGENTS.md'];

            const [{ open, realpath, stat }, { homedir }, { dirname, join, resolve }] = await Promise.all([
                import('node:fs/promises'),
                import('node:os'),
                import('node:path'),
            ]);
            const exists = async target => {
                try {
                    await stat(target);
                    return true;
                } catch {
                    return false;
                }
            };
            const probeInstruction = async (dir, names, budget) => {
                for (const name of names) {
                    const filePath = join(dir, name);
                    try {
                        const info = await stat(filePath);
                        if (!info.isFile() || info.size <= 0) continue;
                        const toRead = Math.min(info.size, budget);
                        const handle = await open(filePath, 'r');
                        try {
                            const buffer = Buffer.alloc(toRead);
                            const { bytesRead } = await handle.read(buffer, 0, toRead, 0);
                            const text = buffer.toString('utf8', 0, bytesRead);
                            if (text.trim() === '') continue;
                            const canonical = await realpath(filePath).catch(() => filePath);
                            return { path: filePath, canonical, bytes: bytesRead, tokens: estimateTokens(text) };
                        } finally {
                            await handle.close();
                        }
                    } catch {
                        // Ignore unreadable or missing instruction candidates.
                    }
                }
                return undefined;
            };

            const dirs = [];
            let current = resolve(cwd);
            let foundRoot = false;
            while (true) {
                dirs.unshift(current);
                for (const marker of markers) {
                    if (await exists(join(current, marker))) {
                        foundRoot = true;
                        break;
                    }
                }
                if (foundRoot) break;
                const parent = dirname(current);
                if (parent === current) break;
                current = parent;
            }
            const projectDirs = foundRoot ? dirs : [resolve(cwd)];
            const codexHome = process.env.CODEX_HOME || join(homedir(), '.codex');
            const seen = new Set();
            const found = [];
            let remaining = maxBytes;

            const addDir = async (dir, names) => {
                if (remaining <= 0) return;
                const hit = await probeInstruction(dir, names, remaining);
                if (!hit || seen.has(hit.canonical)) return;
                seen.add(hit.canonical);
                remaining = Math.max(0, remaining - hit.bytes);
                found.push({ path: hit.path, tokens: hit.tokens });
            };

            await addDir(codexHome, globalNames);
            for (const dir of projectDirs) await addDir(dir, projectNames);
            return found;
        };

        const loadSkills = async () => {
            if (typeof cwd !== 'string' || cwd === '') return [];
            const response = asRecord(await callOptional(CLIENT?.skillsList, { cwds: [cwd] }));
            const seen = new Set();
            const result = [];
            for (const entry of asArray(response?.data)) {
                for (const raw of asArray(asRecord(entry)?.skills)) {
                    const skill = asRecord(raw);
                    const name = typeof skill?.name === 'string' ? skill.name : '';
                    const key = name.toLowerCase();
                    if (!name || skill.enabled === false || seen.has(key)) continue;
                    seen.add(key);
                    const summary = [
                        name,
                        typeof skill.shortDescription === 'string' ? skill.shortDescription
                            : typeof skill.description === 'string' ? skill.description : '',
                        typeof skill.path === 'string' ? skill.path : '',
                    ].join(' ');
                    result.push({ name, tokens: estimateTokens(summary) });
                }
            }
            return result;
        };

        const loadTools = async () => {
            if (typeof threadId !== 'string' || threadId === '') return [];
            const result = [];
            let cursor;
            for (let page = 0; page < 10; page++) {
                const answer = asRecord(await callOptional(CLIENT?.mcpServerStatusList, {
                    threadId,
                    detail: 'toolsAndAuthOnly',
                    limit: 100,
                    ...(cursor ? { cursor } : {}),
                }));
                if (!answer) break;
                for (const raw of asArray(answer.data)) {
                    const server = asRecord(raw);
                    const serverName = typeof server?.name === 'string' ? server.name : '';
                    if (!serverName) continue;
                    const rawTools = server.tools;
                    const entries = Array.isArray(rawTools)
                        ? rawTools.map(tool => [typeof tool?.name === 'string' ? tool.name : '', tool])
                        : Object.entries(asRecord(rawTools) ?? {});
                    for (const [key, value] of entries) {
                        const tool = asRecord(value);
                        const name = typeof tool?.name === 'string' && tool.name ? tool.name : key;
                        if (!name) continue;
                        let serialized = name;
                        try {
                            serialized = JSON.stringify(tool ?? name) || name;
                        } catch {
                            serialized = name;
                        }
                        result.push({ name, server: serverName, tokens: estimateTokens(serialized) });
                    }
                }
                cursor = typeof answer.nextCursor === 'string' && answer.nextCursor !== '' ? answer.nextCursor : undefined;
                if (!cursor) break;
            }
            return result;
        };

        const [configAnswer, skills, tools] = await Promise.all([
            typeof cwd === 'string' && cwd !== ''
                ? callOptional(CLIENT?.configRead, { includeLayers: false, cwd })
                : Promise.resolve(undefined),
            loadSkills(),
            loadTools(),
        ]);
        const files = await loadFiles(asRecord(asRecord(configAnswer)?.config));
        const usedTokens = typeof context?.used === 'number' && Number.isFinite(context.used) && context.used > 0
            ? context.used : 0;
        const categories = usedTokens > 0 ? [{ name: 'Context used', tokens: usedTokens, kind: 'used' }] : [];
        return {
            ...context,
            categories,
            ...(files.length > 0 ? { files } : {}),
            ...(skills.length > 0 ? { skills } : {}),
            ...(tools.length > 0 ? { tools } : {}),
        };
    } catch (error) {
        debug?.(`codex: context usage failed (${error instanceof Error ? error.message : String(error)})`);
        return fallback;
    }
}

const bundledCodexContext = [
    ['context: { usage: async () => ({ ...context, categories: [] }) },',
        `context: { usage: () => (${codexContextUsage.toString()})({ hub, CLIENT, cwd: deps.cwd, threadId: deps.threadId(), context, debug: deps.debug }) },`],
];
// Injected into the plugin bundle. Keep this helper independent of preload scope.
function formatPrettyContextReport({ context, channel, t, fallback }) {
    if (!context || typeof context !== 'object') return [];
    try {
        const asList = value => (Array.isArray(value) ? value : []);
        const rawSections = asList(context.sections);
        const files = asList(context.files);
        const runtimeContexts = asList(context.contexts);
        const skills = asList(context.skills);
        const tools = asList(context.tools);
        if (rawSections.length + files.length + runtimeContexts.length + skills.length + tools.length === 0) {
            return [];
        }

        const displayWidth = text => {
            let width = 0;
            for (const ch of String(text || '')) {
                const cp = ch.codePointAt(0) ?? 0;
                width += (
                    (cp >= 0x1100 && cp <= 0x115f) ||
                    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
                    (cp >= 0xac00 && cp <= 0xd7a3) ||
                    (cp >= 0xf900 && cp <= 0xfaff) ||
                    (cp >= 0xfe10 && cp <= 0xfe6f) ||
                    (cp >= 0xff00 && cp <= 0xff60) ||
                    (cp >= 0xffe0 && cp <= 0xffe6) ||
                    (cp >= 0x20000 && cp <= 0x3fffd)
                ) ? 2 : 1;
            }
            return width;
        };
        const padEndWidth = (text, target) => `${text}${' '.repeat(Math.max(2, target - displayWidth(text)))}`;
        const fmtTokens = n => {
            if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
            if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
            return String(Math.round(n));
        };
        const home = process.env.HOME || process.env.USERPROFILE || '';
        const shortenPath = filePath => {
            const value = String(filePath || '');
            if (home && (value === home || value.startsWith(`${home}/`))) {
                return `~${value.slice(home.length)}`;
            }
            return value;
        };
        const truncateText = (text, max = 800) => {
            const value = String(text ?? '');
            if (value.length <= max) return value;
            return `${value.slice(0, max)}${t('context-truncated')}`;
        };
        const isInlineValue = value => {
            const text = String(value ?? '').trim();
            return text.length > 0 && text.length <= 36 && !text.includes('\n');
        };
        const parseTokenCount = value => {
            if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
            const match = /^\s*([\d,]+)\s*tokens\s*$/i.exec(String(value ?? ''));
            if (!match) return undefined;
            const parsed = Number(match[1].replace(/,/g, ''));
            return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
        };
        const sumTokens = (entries, getValue) => {
            let total = 0;
            let count = 0;
            for (const entry of entries) {
                const n = parseTokenCount(getValue(entry));
                if (n !== undefined) {
                    total += n;
                    count += 1;
                }
            }
            return count > 0 ? total : undefined;
        };
        const formatTokensLabel = n => t('context-tokens', { n: Math.round(n).toLocaleString() });

        const occupancy = channel?.contextOccupancy;
        const lastUsage = channel?.lastUsage;
        const windowSize = typeof occupancy?.contextWindow === 'number' && occupancy.contextWindow > 0
            ? occupancy.contextWindow
            : typeof channel?.contextWindow === 'number' && channel.contextWindow > 0
                ? channel.contextWindow
                : undefined;
        let usedTokens = typeof occupancy?.usedTokens === 'number' && occupancy.usedTokens >= 0
            ? occupancy.usedTokens
            : lastUsage && typeof lastUsage === 'object'
                ? (Number(lastUsage.input) || 0) + (Number(lastUsage.cacheRead) || 0) + (Number(lastUsage.cacheWrite) || 0)
                : undefined;
        const synthUsageOnly = rawSections.length === 1 && rawSections[0]?.name === 'Context used';
        if ((usedTokens === undefined || usedTokens === 0) && synthUsageOnly) {
            const parsed = parseTokenCount(rawSections[0].text);
            if (parsed !== undefined && parsed > 0) usedTokens = parsed;
        }
        const sections = synthUsageOnly && (windowSize !== undefined || usedTokens !== undefined) ? [] : rawSections;

        const lines = [];
        const model = channel?.modelDisplay || channel?.model || '';
        const headerParts = [t('context-loaded')];
        if (model) headerParts.push(model);
        lines.push(headerParts.join(' · '));

        if (windowSize !== undefined && windowSize > 0) {
            const used = Math.max(0, usedTokens ?? 0);
            const pct = Math.max(0, Math.min(100, Math.round((used / windowSize) * 100)));
            const barWidth = 20;
            const filled = used > 0 ? Math.max(1, Math.min(barWidth, Math.round((pct / 100) * barWidth))) : 0;
            const bar = `${'█'.repeat(filled)}${'░'.repeat(barWidth - filled)}`;
            lines.push(`${bar}  ${pct}% (${fmtTokens(used)} / ${fmtTokens(windowSize)} tokens)`);
        } else if (usedTokens !== undefined && usedTokens > 0) {
            lines.push(`Context used  ${formatTokensLabel(usedTokens)}`);
        }

        const pushSection = (title, bodyLines, totalTokens) => {
            if (bodyLines.length === 0) return;
            lines.push('');
            lines.push(`▸ ${title}${totalTokens === undefined ? '' : ` · ${formatTokensLabel(totalTokens)}`}`);
            lines.push(...bodyLines);
        };

        const formatEntries = (entries, getLabel, getDetail, maxChars = 800, indent = '  ') => {
            const allInline = entries.every(item => isInlineValue(getDetail(item)));
            if (allInline) {
                const maxLabel = Math.min(36, Math.max(8, ...entries.map(item => displayWidth(getLabel(item)))));
                const details = entries.map(item => String(getDetail(item)).trim());
                const alignRight = details.every(value => parseTokenCount(value) !== undefined);
                const maxDetail = alignRight ? Math.max(...details.map(displayWidth)) : 0;
                return entries.map((item, idx) => {
                    const label = getLabel(item);
                    const detail = details[idx];
                    const rightPad = alignRight ? ' '.repeat(Math.max(0, maxDetail - displayWidth(detail))) : '';
                    return `${indent}• ${padEndWidth(label, maxLabel + 2)}${rightPad}${detail}`;
                });
            }
            const out = [];
            for (const item of entries) {
                const label = getLabel(item);
                const detail = String(getDetail(item) ?? '').trim();
                if (detail === '') {
                    out.push(`${indent}• ${label}`);
                } else if (isInlineValue(detail)) {
                    out.push(`${indent}• ${label}  ${detail}`);
                } else {
                    out.push(`${indent}• ${label}`);
                    for (const row of truncateText(detail, maxChars).split('\n')) {
                        out.push(`${indent}  ${row}`);
                    }
                }
            }
            return out;
        };

        if (sections.length > 0) {
            pushSection(
                t('context-panel-sections', { n: sections.length }),
                formatEntries(sections, item => item.name, item => item.text, 800),
                sumTokens(sections, item => item.text)
            );
        }
        if (files.length > 0) {
            const fileTotal = sumTokens(files, file => file.tokens);
            const hasFileTokens = files.some(file => parseTokenCount(file.tokens) !== undefined);
            const fileLines = hasFileTokens
                ? formatEntries(
                    files,
                    file => shortenPath(file.displayPath),
                    file => {
                        const n = parseTokenCount(file.tokens);
                        return n === undefined ? '' : formatTokensLabel(n);
                    },
                    240
                )
                : files.map(file => `  • ${shortenPath(file.displayPath)}`);
            pushSection(t('context-panel-files', { n: files.length }), fileLines, fileTotal);
        }
        if (runtimeContexts.length > 0) {
            pushSection(
                t('context-panel-runtime', { n: runtimeContexts.length }),
                formatEntries(runtimeContexts, item => item.name, item => item.text, 800),
                sumTokens(runtimeContexts, item => item.text)
            );
        }
        if (skills.length > 0) {
            pushSection(
                t('context-panel-skills', { n: skills.length }),
                formatEntries(skills, item => item.name, item => item.description, 240),
                sumTokens(skills, item => item.description)
            );
        }
        if (tools.length > 0) {
            const direct = [];
            const groups = new Map();
            for (const tool of tools) {
                const full = String(tool.name || '');
                const sep = full.indexOf(' › ');
                if (sep > 0) {
                    const server = full.slice(0, sep);
                    const shortName = full.slice(sep + 3);
                    if (!groups.has(server)) groups.set(server, []);
                    groups.get(server).push({ name: shortName, description: tool.description });
                } else {
                    direct.push(tool);
                }
            }
            const toolLines = [];
            if (direct.length > 0) {
                toolLines.push(...formatEntries(direct, item => item.name, item => item.description, 160, '  '));
            }
            for (const [server, serverTools] of groups) {
                const groupTotal = sumTokens(serverTools, item => item.description);
                const groupMeta = groupTotal === undefined
                    ? `${serverTools.length}`
                    : `${serverTools.length} · ${formatTokensLabel(groupTotal)}`;
                toolLines.push(`  ${server} (${groupMeta})`);
                toolLines.push(...formatEntries(serverTools, item => item.name, item => item.description, 160, '    '));
            }
            pushSection(
                t('context-panel-tools', { n: tools.length }),
                toolLines,
                sumTokens(tools, item => item.description)
            );
        }

        return lines;
    } catch {
        return typeof fallback === 'function' ? fallback(context) : [];
    }
}

const contextFileTokensEdit = [[
    'files: (usage.files ?? []).map((file) => ({ displayPath: file.path.startsWith(`${state2.cwd}/`) ? `./${file.path.slice(state2.cwd.length + 1)}` : file.path })),',
    'files: (usage.files ?? []).map((file) => ({ displayPath: file.path.startsWith(`${state2.cwd}/`) ? `./${file.path.slice(state2.cwd.length + 1)}` : file.path, ...typeof file.tokens === "number" ? { tokens: file.tokens } : {} })),',
]];

const contextCommandAnchor = [
    '        const context = channel.loadedContext;',
    '        if (context === void 0) {',
    '          channel.notify(t("context-unavailable"), { color: "warning" });',
    '          return true;',
    '        }',
    '        channel.pushLocal("/context", formatLoadedContextReport(context));',
    '        return true;',
].join('\n');
const contextCommandFallback = [[contextCommandAnchor, [
    '        const context = channel.loadedContext;',
    `        const lines = (${formatPrettyContextReport.toString()})({ context, channel, t, fallback: formatLoadedContextReport });`,
    '        if (lines.length === 0) {',
    '          channel.notify(t("context-unavailable"), { color: "warning" });',
    '          return true;',
    '        }',
    '        channel.pushLocal("/context", lines, { preserveWhitespace: true });',
    '        return true;',
].join('\n')]];

const bundleEdits = [
    ['dsh-adapter/host-entry.js', [['function noteHostUnavailable(kernel, error) {',
        `function noteHostUnavailable(kernel, error) {
  if (kernel !== "dsh" && error?.message === NO_DSH_ON_PATH) return;`]]],
    ['dsh-adapter/plugin.js', [
        ['chrome !== "minimal" && driftLine != null &&',
            'chrome !== "minimal" && driftLine != null && !driftLine.versions.every(version => version === "missing") &&'],
    ]],
    ['dsh-adapter/plugin.js', contextFileTokensEdit, { optional: true }],
    ['dsh-adapter/plugin.js', contextCommandFallback, { optional: true }],
    [/^chunks\/codex-[\w-]+\.js$/, bundledCodex],
    [/^chunks\/codex-[\w-]+\.js$/, bundledCodexContext, { optional: true }],
];
if (process.env.DSH_TUI_CODEX_DAEMON === '1') {
    bundleEdits.push([/^chunks\/codex-[\w-]+\.js$/, bundledDaemon]);
}

// Fail closed on incompatible bundles. Never silently start a persistent session.
const ephemeral = process.env.DSH_TUI_EPHEMERAL === '1' &&
    process.argv[1]?.endsWith(bundleRoot + 'dsh-adapter/host-entry.js');
if (ephemeral) {
    bundleEdits.unshift(['dsh-adapter/plugin.js', [
        // Keep in-memory input recall, but skip the shared on-disk prompt history.
        ['void appendHistory(text, channel.cwd);', ''],
        ['void appendHistory(text);', ''],
        ['const backendPinned = configuredBackend',
            'if (!["codex", "pi"].includes(backendChoice)) throw new Error("dst: --ephemeral requires codex or pi");\n  const backendPinned = configuredBackend'],
        ['const prefs = launch.sessionPrefs(host);',
            'const prefs = { ...launch.sessionPrefs(host), setLastSession() {}, touch() {} };'],
        ['const resumeId = requested === void 0',
            'if (requested) throw new Error("dst: cannot resume in --ephemeral mode");\n  const resumeId = requested === void 0'],
        ['open: (target) => backend.open(target,',
            'open: (target) => target.kind !== "create" ? Promise.reject(new Error("dst: cannot resume in --ephemeral mode")) : backend.open(target,'],
        ['persisted: (_sessionId, rows) => rows.some((row) => row.kind === "user"),', 'persisted: () => false,'],
    ]], [/^chunks\/codex-[\w-]+\.js$/, [
        // Covers initial creation, clearing context, forks and rewinds on either transport.
        ['return connection.call(method, params, options);',
            'if (method === "thread/start" || method === "thread/fork") params = { ...params, ephemeral: true };\n      return connection.call(method, params, options);'],
        ['deps.prefs.write({ lastSession: threadId });\n    deps.prefs.touch(threadId);', ''],
    ]]);
}

function patchBundle(name, loaded, onMismatch = message => process.emitWarning(message)) {
    for (const [pattern, edits, options] of bundleEdits) {
        if (typeof pattern === 'string' ? pattern !== name : !pattern.test(name)) continue;
        let source = loaded.source.toString();
        let matched = true;
        for (const [anchor, replacement] of edits) {
            if (!source.includes(anchor) || source.indexOf(anchor) !== source.lastIndexOf(anchor)) {
                matched = false;
                if (options?.optional) break;
                const message = `dsh-tui: incompatible standalone integration in ${name} (${anchor.slice(0, 30)})`;
                if (ephemeral) throw new Error(message);
                onMismatch(message);
                return loaded;
            }
            source = source.replace(anchor, () => replacement);
        }
        if (matched) loaded = { ...loaded, source };
    }
    return loaded;
}

// Non-interactive startup stops before Codex is loaded. Check its lazy bundle too.
if (process.env.DSH_TUI_CHECK_INTEGRATION === '1' && process.argv[1]?.endsWith(`${bundleRoot}dsh-adapter/host-entry.js`)) {
    const { readFileSync, readdirSync } = await import('node:fs');
    const { dirname, join } = await import('node:path');
    const root = dirname(dirname(process.argv[1]));
    const codex = readdirSync(join(root, 'chunks')).filter(name => /^codex-[\w-]+\.js$/.test(name));
    if (codex.length !== 1) throw new Error('Cannot identify the dsh-tui Codex bundle');
    for (const name of ['dsh-adapter/host-entry.js', 'dsh-adapter/plugin.js', `chunks/${codex[0]}`]) {
        patchBundle(name, { source: readFileSync(join(root, name), 'utf8') }, message => { throw new Error(message); });
    }
}

nodeModule.registerHooks?.({
    load(url, context, nextLoad) {
        const loaded = nextLoad(url, context);
        if (!url.startsWith('file:') || loaded.format !== 'module') {
            return loaded;
        }
        const bundle = url.lastIndexOf(bundleRoot);
        if (bundle >= 0) return patchBundle(url.slice(bundle + bundleRoot.length), loaded);
        const match = sourceEdits.find(([path]) => url.endsWith(path));
        if (match === undefined) {
            return loaded;
        }
        const [path, edits] = match;
        const source = loaded.source?.toString() ?? '';
        if (!edits.every(([anchor]) => source.includes(anchor) && source.indexOf(anchor) === source.lastIndexOf(anchor))) {
            if (path === backendPath) {
                process.emitWarning('Cannot enable DSH_TUI_CODEX_DAEMON with this version of dsh-tui');
            }
            if (path === sessionPath) {
                process.emitWarning('Cannot defer or archive unused Codex sessions with this version of dsh-tui');
            }
            return loaded;
        }
        return { ...loaded, source: edits.reduce((code, [anchor, edit]) => code.replace(anchor, edit), source) };
    },
});
