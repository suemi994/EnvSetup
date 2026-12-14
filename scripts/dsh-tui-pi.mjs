import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Standalone Cordis has no profile loader. Register the pinned Pi plugin before
// the host resolves --backend or builds the /kernel menu. NODE_OPTIONS also
// reaches Pi and its child processes, so only run in the TUI host entry.
const entry = process.argv[1] ?? '';
const suffix = '/@deepseek-harness-tui/dsh-tui/lib/bundle/dsh-adapter/host-entry.js';
if (entry.endsWith(suffix)) {
    const modules = entry.slice(0, -suffix.length);
    const pluginRoot = join(modules, '@suemi/dsh-pi-backend');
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
}
