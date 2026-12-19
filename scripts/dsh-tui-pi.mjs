import { readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Standalone Cordis has no profile loader. Register the Pi plugin before
// the host resolves --backend or builds the /kernel menu. NODE_OPTIONS also
// reaches Pi and its child processes, so only run in the TUI host entry.
const entry = process.argv[1] ?? '';
const suffix = '/@deepseek-harness-tui/dsh-tui/lib/bundle/dsh-adapter/host-entry.js';
if (entry.endsWith(suffix)) {
    const modules = entry.slice(0, -suffix.length);
    const pluginRoot = join(modules, '@suemi/dsh-pi-backend');
    let requireEphemeralPi = process.env.DSH_TUI_EPHEMERAL === '1';
    if (requireEphemeralPi) {
        // Keep the assigned UUID for RPC identity checks, but never open a session file.
        const { registerHooks } = await import('node:module');
        const sessionURL = pathToFileURL(join(pluginRoot, 'session.js')).href;
        registerHooks({
            load(url, context, nextLoad) {
                const loaded = nextLoad(url, context);
                if (url !== sessionURL) return loaded;
                const source = loaded.source.toString();
                const anchor = "else args.push('--session-id', this.piSessionId);";
                if (source.split(anchor).length !== 2) throw new Error('dst: incompatible Pi --ephemeral integration');
                requireEphemeralPi = false;
                return { ...loaded, source: source.replace(anchor, "else args.push('--no-session', '--session-id', this.piSessionId);") };
            },
        });
    }
    await import(pathToFileURL(join(pluginRoot, 'patches/pi-suggestions-preload.js')));
    const chunks = join(dirname(entry), '../chunks');
    const registries = readdirSync(chunks).filter(name => /^backend-registry-[\w-]+\.js$/.test(name));
    if (registries.length !== 1) throw new Error('Cannot identify the dsh-tui backend registry');
    const registry = await import(pathToFileURL(join(chunks, registries[0])));
    if (!registry.isRegisteredBackend('pi')) {
        const plugin = await import(pathToFileURL(join(pluginRoot, 'register.js')));
        if (plugin.manifest.id !== 'pi' || plugin.backend.id !== 'pi') {
            throw new Error('Invalid dsh-tui Pi backend');
        }
        registry.registerBackend({ manifest: plugin.manifest, load: async () => plugin });
    }
    if (requireEphemeralPi) throw new Error('dst: cannot activate Pi --ephemeral');
    // The updater stops at the non-TTY guard, after the host loads its UI.
    if (process.env.DSH_TUI_CHECK_INTEGRATION === '1') {
        const { bundledSuggestionsReady } = await import(pathToFileURL(join(pluginRoot, 'prompt-suggestions.js')));
        process.once('exit', () => {
            if (registry.isRegisteredBackend('pi') && bundledSuggestionsReady()) {
                writeFileSync(join(process.env.HOME, 'pi-ready'), 'ok');
            }
        });
    }
}
