import * as nodeModule from 'node:module';

const translatorPath =
    '/node_modules/@deepseek-harness-tui/dsh-tui/lib/types/backends/codex/translate/live.js';
const commandsPath =
    '/node_modules/@deepseek-harness-tui/dsh-tui/lib/types/backends/codex/session/commands.js';
const sessionPath =
    '/node_modules/@deepseek-harness-tui/dsh-tui/lib/types/backends/codex/session/session.js';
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
const bundleEdits = [
    ['dsh-adapter/host-entry.js', [['function noteHostUnavailable(kernel, error) {',
        `function noteHostUnavailable(kernel, error) {
  if (kernel !== "dsh" && error?.message === NO_DSH_ON_PATH) return;`]]],
    ['dsh-adapter/plugin.js', [['chrome !== "minimal" && driftLine != null &&',
        'chrome !== "minimal" && driftLine != null && !driftLine.versions.every(version => version === "missing") &&']]],
    [/^chunks\/codex-[\w-]+\.js$/, bundledCodex],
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
    for (const [pattern, edits] of bundleEdits) {
        if (typeof pattern === 'string' ? pattern !== name : !pattern.test(name)) continue;
        let source = loaded.source.toString();
        for (const [anchor, replacement] of edits) {
            if (!source.includes(anchor) || source.indexOf(anchor) !== source.lastIndexOf(anchor)) {
                const message = `dsh-tui: incompatible standalone integration in ${name} (${anchor.slice(0, 30)})`;
                if (ephemeral) throw new Error(message);
                onMismatch(message);
                return loaded;
            }
            source = source.replace(anchor, () => replacement);
        }
        loaded = { ...loaded, source };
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
        if (!url.endsWith(commandsPath) && !url.endsWith(translatorPath) && !url.endsWith(sessionPath)) {
            return loaded;
        }

        const source = loaded.source?.toString() ?? '';
        if (url.endsWith(sessionPath)) {
            const firstMatch = source.indexOf(startupVersionNotice);
            if (firstMatch < 0 || firstMatch !== source.lastIndexOf(startupVersionNotice)) {
                return loaded;
            }
            return { ...loaded, source: source.replace(startupVersionNotice, '') };
        }
        if (url.endsWith(commandsPath)) {
            if (!skillCommandEdits.every(([anchor]) => source.includes(anchor) && source.indexOf(anchor) === source.lastIndexOf(anchor))) {
                return loaded;
            }
            return {
                ...loaded,
                source: skillCommandEdits.reduce((code, [anchor, edit]) => code.replace(anchor, edit), source),
            };
        }

        const firstMatch = source.indexOf(original);
        if (firstMatch < 0 || firstMatch !== source.lastIndexOf(original)) {
            return loaded;
        }

        return { ...loaded, source: source.replace(original, replacement) };
    },
});
