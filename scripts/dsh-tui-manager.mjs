import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync,
    renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(process.env.DSH_TUI_STANDALONE_DIR || join(homedir(), '.local/share/dsh-tui-standalone'));
const active = join(root, 'profiles/dsh-tui');
const tui = '@deepseek-harness-tui/dsh-tui';
const pi = '@suemi/dsh-pi-backend';
const upstream = 'suemi994/dsh-pi-backend';
// First local commit with the standalone suggestion hooks. Never downgrade to an older release.
const bootstrap = '6607915666ca8528b5e0e3f9ea1dd882dbb1dc92';
const runtime = ['@deepseek-ai/cordis@4.1.0', '@deepseek-ai/schemastery@3.19.0',
    ...['atomic-write', 'session', 'user-questions', 'tool-ask-user'].map(name => `@deepseek-ai/dsh-${name}@0.2.2-rc.5`)];
const versionPattern = /^\d+\.\d+\.\d+(?:-[\w.-]+)?$/;
const modules = dir => join(dir, 'profiles/dsh-tui/node_modules');
const plugin = dir => join(modules(dir), pi);
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const versionOf = dir => json(join(dir, 'package.json')).version;
const run = (command, args, opts = {}) => execFileSync(command, args, {
    encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'inherit'], ...opts,
})?.trim();

function installed(dir) {
    const record = join(dir, 'pi-source.json');
    return {
        tui: versionOf(join(modules(dir), tui)),
        pi: versionOf(plugin(dir)),
        source: existsSync(record) ? json(record) : undefined,
    };
}

function showVersion(dir) {
    const info = installed(dir);
    console.log(`dsh-tui ${info.tui}`);
    const source = info.source;
    console.log(`${pi} ${info.pi} (${source ? `${source.tag || 'local'} ${source.commit.slice(0, 7)}` : 'legacy'})`);
    console.log(`Node.js ${process.version}`);
    for (const cli of ['pi', 'codex']) {
        const result = spawnSync(cli, ['--version'], { encoding: 'utf8', timeout: 5000 });
        console.log(`${cli} CLI ${result.status === 0 ? result.stdout.trim().replace(/^codex-cli /, '') : 'unavailable'}`);
    }
    for (const name of Object.keys(json(join(dir, 'package.json')).dependencies)) {
        console.log(`${name} ${versionOf(join(dir, 'node_modules', name))}`);
    }
}

function latestPi() {
    const endpoint = `repos/${upstream}/releases/latest`;
    const gh = spawnSync('gh', ['api', '--hostname', 'github.com', endpoint], {
        encoding: 'utf8', timeout: 20000, env: { ...process.env, GH_PROMPT_DISABLED: '1' },
    });
    const response = gh.status === 0 ? gh.stdout : run('curl', [
        '-fsSL', '--max-time', '20', '--retry', '1', `https://api.github.com/${endpoint}`,
    ]);
    const release = JSON.parse(response);
    if (release.draft || release.prerelease || !/^v?\d+\.\d+\.\d+$/.test(release.tag_name)) {
        throw new Error('Expected a stable Pi release tag from GitHub');
    }
    return release.tag_name;
}

function newer(a, b) {
    const left = a.split('.').map(Number);
    const right = b.split('.').map(Number);
    const index = left.findIndex((value, i) => value !== right[i]);
    return index >= 0 && left[index] > right[index];
}

function installPi(dir, stage, tag) {
    let repo = process.env.DSH_PI_BACKEND_REPO || join(homedir(), 'WorkRoot/agents/dsh-pi-backend');
    let commit = bootstrap;
    if (tag) {
        repo = join(stage, 'source');
        run('git', ['init', '--bare', '-q', repo]);
        run('git', ['-C', repo, 'fetch', '--depth=1', `https://github.com/${upstream}.git`, `refs/tags/${tag}`]);
        commit = run('git', ['-C', repo, 'rev-parse', 'FETCH_HEAD^{commit}']);
    } else if (!existsSync(repo)) {
        throw new Error(`GitHub release lacks standalone Pi support. Set DSH_PI_BACKEND_REPO to a checkout containing ${bootstrap.slice(0, 7)}.`);
    }
    const archive = join(stage, 'pi.tar');
    run('git', ['-C', repo, 'archive', '-o', archive, commit]);
    const target = plugin(dir);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    run('tar', ['-xf', archive, '-C', target]);
    const manifest = json(join(target, 'package.json'));
    if (manifest.name !== pi || manifest.version !== (tag?.replace(/^v/, '') ?? '0.2.8')) {
        throw new Error('The Pi plugin manifest does not match its release');
    }
    writeFileSync(join(dir, 'pi-source.json'), JSON.stringify({ tag, commit }) + '\n');
}

function installTui(dir, version) {
    const install = (prefix, packages) => run('npm', ['install', '--prefix', prefix, '--save-exact',
        '--ignore-scripts', '--no-audit', '--no-fund', ...packages], { stdio: 'inherit', timeout: 300000 });
    // Only the TUI skips optional backend peers. Runtime packages need normal peer resolution.
    install(dir, runtime);
    install(join(dir, 'profiles/dsh-tui'), ['--legacy-peer-deps', `${tui}@${version}`]);
}

function verify(dir, stage) {
    const bin = join(stage, 'bin');
    mkdirSync(bin);
    symlinkSync(process.execPath, join(bin, 'node'));
    for (const backend of ['codex', 'pi']) {
        const home = join(stage, `check-${backend}`);
        mkdirSync(home);
        const result = spawnSync(join(modules(dir), '.bin/dsh-tui'), ['--backend', backend], {
            cwd: home, timeout: 20000, encoding: 'utf8',
            env: { HOME: home, PATH: bin, DSH_HOME: dir, DSH_TUI_CHECK_INTEGRATION: '1',
                // Each probe loads Pi and checks the lazy Codex bundle. Cover both modes.
                DSH_TUI_EPHEMERAL: backend === 'pi' ? '1' : '0',
                DSH_TUI_CODEX_DAEMON: '1',
                NODE_OPTIONS: ['dsh-tui-pi.mjs', 'dsh-tui-quiet-hooks.mjs']
                    .map(file => `--import="${join(import.meta.dirname, file)}"`).join(' ') },
        });
        const log = result.stdout + result.stderr;
        if (result.error || !log.includes('requires an interactive terminal')) {
            throw new Error(`${backend} startup failed\n${result.error || log}`);
        }
        if (!existsSync(join(home, 'pi-ready'))) {
            throw new Error(`Pi registration or automatic suggestions incompatible with the ${backend} host`);
        }
    }
}

function parseArgs(args) {
    const mode = args[0]?.startsWith('--') ? args.shift() : 'all';
    const requested = args[0] || 'latest';
    if (!['all', '--tui', '--plugins'].includes(mode) || args.length > 1 ||
        (mode === '--plugins' && args.length) || (requested !== 'latest' && !versionPattern.test(requested))) {
        throw new Error('Usage: dst update [--tui [latest|VERSION] | --plugins | latest | VERSION]');
    }
    return { mode, requested };
}

function planUpdate(args, old) {
    const { mode, requested } = parseArgs(args);
    if (mode !== 'all' && !old) throw new Error('Run dst update first to install both components');
    let version = mode === '--plugins' ? old.tui : requested;
    if (version === 'latest') version = run('npm', ['view', tui, 'dist-tags.latest', '--prefer-online']);
    if (!versionPattern.test(version)) throw new Error('Invalid npm version');
    // Explicit version selection is an offline-capable TUI rollback. Preserve the current plugin.
    if (mode === '--tui' || (mode === 'all' && requested !== 'latest' && old)) return { version };
    const tag = latestPi();
    const baseline = old?.pi || '0.2.8';
    if (newer(tag.replace(/^v/, ''), baseline)) return { version, tag, changePi: true };
    const migrate = !old?.source && baseline === '0.2.8';
    console.log(`Pi GitHub ${tag}, keeping ${baseline}${migrate ? ' with local fix 6607915' : ''}`);
    return { version, changePi: migrate };
}

function prepare(stage, current, old, { version, tag, changePi }) {
    if (version === old?.tui && !changePi) return current;
    const candidate = join(stage, 'runtime');
    const copy = (from, to) => cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    const releases = join(root, 'releases');
    if (!changePi && old?.source) {
        const exact = join(releases, `${version}-pi-${old.source.commit}`);
        if (existsSync(exact)) return exact;
    }
    const cached = existsSync(releases) && readdirSync(releases, { withFileTypes: true })
        .find(item => item.isDirectory() && (item.name === version || item.name.startsWith(`${version}-pi-`)));
    if (version === old?.tui) copy(current, candidate);
    else if (cached) copy(join(releases, cached.name), candidate);
    else installTui(candidate, version);
    if (changePi) installPi(candidate, stage, tag);
    else {
        // A cached TUI may carry an older plugin. Keep the active one for --tui and rollback.
        rmSync(plugin(candidate), { recursive: true, force: true });
        rmSync(join(candidate, 'pi-source.json'), { force: true });
        copy(plugin(current), plugin(candidate));
        if (old.source) copy(join(current, 'pi-source.json'), join(candidate, 'pi-source.json'));
    }
    return candidate;
}

function update(args, current) {
    const old = current && installed(current);
    const plan = planUpdate(args, old);
    const { version } = plan;
    const stage = mkdtempSync(join(root, '.install-'));
    try {
        const candidate = prepare(stage, current, old, plan);
        const next = installed(candidate);
        if (next.tui !== version) throw new Error('Unexpected installed TUI version');
        verify(candidate, stage);
        if (candidate !== current) {
            let release = candidate;
            if (candidate === join(stage, 'runtime')) {
                release = join(root, 'releases', `${version}-pi-${next.source?.commit || stage.slice(-6)}`);
                mkdirSync(join(root, 'releases'), { recursive: true });
                renameSync(candidate, release);
            }
            mkdirSync(join(root, 'profiles'), { recursive: true });
            symlinkSync(join(release, 'profiles/dsh-tui'), join(stage, 'active'));
            renameSync(join(stage, 'active'), active);
        }
        console.log(`dsh-tui ${version}, Pi backend ${next.pi} (${next.source?.commit.slice(0, 7) || 'legacy'}) ready`);
    } finally {
        rmSync(stage, { recursive: true, force: true });
    }
}

try {
    const link = lstatSync(active, { throwIfNoEntry: false });
    if (link && !link.isSymbolicLink()) throw new Error(`Refusing to replace ${active}`);
    const current = existsSync(active) ? resolve(realpathSync(active), '../..') : undefined;
    if (process.argv[2] === 'version') {
        if (!current) throw new Error('No standalone installation. Run dst update first.');
        showVersion(current);
    } else update(process.argv.slice(3), current);
} catch (error) {
    console.error(`dsh-tui: ${error.message}`);
    process.exitCode = 1;
}
