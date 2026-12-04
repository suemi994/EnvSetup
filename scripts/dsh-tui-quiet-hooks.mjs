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

nodeModule.registerHooks?.({
    load(url, context, nextLoad) {
        const loaded = nextLoad(url, context);
        if (!url.startsWith('file:') || loaded.format !== 'module' ||
            (!url.endsWith(commandsPath) && !url.endsWith(translatorPath) && !url.endsWith(sessionPath))) {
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
