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
    if (process.env.DSH_PI_BACKEND_UPSTREAM_TAG) {
        const tag = process.env.DSH_PI_BACKEND_UPSTREAM_TAG;
        if (!/^v?\d+\.\d+\.\d+$/.test(tag)) throw new Error('Invalid DSH_PI_BACKEND_UPSTREAM_TAG');
        return tag;
    }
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

function tryLatestPi() {
    try {
        return latestPi();
    } catch {
        return undefined;
    }
}

function localPi(ref) {
    const configured = process.env.DSH_PI_BACKEND_REPO;
    const repo = resolve(configured || join(homedir(), 'WorkRoot/agents/dsh-pi-backend'));
    if (!existsSync(repo)) {
        if (configured || ref) throw new Error(`Local Pi repo not found: ${repo}`);
        return undefined;
    }
    const target = ref || process.env.DSH_PI_BACKEND_REF || 'HEAD';
    const commit = run('git', ['-C', repo, 'rev-parse', `${target}^{commit}`]);
    const pkg = JSON.parse(run('git', ['-C', repo, 'show', `${commit}:package.json`]));
    const manifest = JSON.parse(run('git', ['-C', repo, 'show', `${commit}:dsh-plugin.json`]));
    if (pkg.name !== pi || !versionPattern.test(pkg.version)) {
        throw new Error(`Invalid local Pi package.json at ${commit.slice(0, 7)}`);
    }
    if (manifest.version !== pkg.version) {
        throw new Error(`Local Pi version mismatch at ${commit.slice(0, 7)}: package.json=${pkg.version}, dsh-plugin.json=${manifest.version}`);
    }
    const dirty = run('git', ['-C', repo, 'status', '--porcelain']);
    return { repo, commit, version: pkg.version, dirty: Boolean(dirty) };
}

function newer(a, b) {
    const left = a.split('.').map(Number);
    const right = b.split('.').map(Number);
    const index = left.findIndex((value, i) => value !== right[i]);
    return index >= 0 && left[index] > right[index];
}

function installPi(dir, stage, { tag, local }) {
    let repo;
    let commit;
    let expectedVersion;
    if (local) {
        repo = local.repo;
        commit = local.commit;
        expectedVersion = local.version;
        if (local.dirty) {
            console.error(`dsh-tui: note: ${repo} has uncommitted changes; archiving committed ${commit.slice(0, 7)}`);
        }
    } else if (tag) {
        repo = join(stage, 'source');
        run('git', ['init', '--bare', '-q', repo]);
        run('git', ['-C', repo, 'fetch', '--depth=1', `https://github.com/${upstream}.git`, `refs/tags/${tag}`]);
        commit = run('git', ['-C', repo, 'rev-parse', 'FETCH_HEAD^{commit}']);
        expectedVersion = tag.replace(/^v/, '');
    } else {
        throw new Error('Missing Pi backend source');
    }
    const archive = join(stage, 'pi.tar');
    run('git', ['-C', repo, 'archive', '-o', archive, commit]);
    const target = plugin(dir);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    run('tar', ['-xf', archive, '-C', target]);
    const pkg = json(join(target, 'package.json'));
    const pluginManifest = json(join(target, 'dsh-plugin.json'));
    if (pkg.name !== pi || pkg.version !== expectedVersion || pluginManifest.version !== expectedVersion) {
        throw new Error('The Pi plugin manifest does not match its release');
    }
    const record = local ? { source: 'local', commit } : { source: 'github', tag, commit };
    writeFileSync(join(dir, 'pi-source.json'), JSON.stringify(record) + '\n');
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
                NODE_OPTIONS: [
                    join(plugin(dir), 'patches/standalone-preload.js'),
                    join(import.meta.dirname, 'dsh-tui-quiet-hooks.mjs'),
                ].map(file => `--import="${file}"`).join(' ') },
        });
        const log = result.stdout + result.stderr;
        if (result.error || !log.includes('requires an interactive terminal')) {
            throw new Error(`${backend} startup failed\n${result.error || log}`);
        }
        if (!existsSync(join(home, 'pi-ready'))) {
            throw new Error(`Pi registration or standalone host patches incompatible with the ${backend} host`);
        }
    }
}

function parseArgs(args) {
    const mode = args[0]?.startsWith('--') ? args.shift() : 'all';
    if (mode === '--plugins') {
        if (args.length > 1) {
            throw new Error('Usage: dst update [--tui [latest|VERSION] | --plugins [REF|--upstream] | latest | VERSION]');
        }
        const upstreamFlag = args[0] === '--upstream';
        return { mode, requested: 'latest', ref: upstreamFlag ? undefined : args[0], upstreamFlag };
    }
    const requested = args[0] || 'latest';
    if (!['all', '--tui'].includes(mode) || args.length > 1 ||
        (requested !== 'latest' && !versionPattern.test(requested))) {
        throw new Error('Usage: dst update [--tui [latest|VERSION] | --plugins [REF|--upstream] | latest | VERSION]');
    }
    return { mode, requested, ref: undefined, upstreamFlag: false };
}

function planUpdate(args, old) {
    const { mode, requested, ref, upstreamFlag } = parseArgs(args);
    if (mode !== 'all' && !old) throw new Error('Run dst update first to install both components');
    let version = mode === '--plugins' ? old.tui : requested;
    if (version === 'latest') version = run('npm', ['view', tui, 'dist-tags.latest', '--prefer-online']);
    if (!versionPattern.test(version)) throw new Error('Invalid npm version');
    // Explicit version selection is an offline-capable TUI rollback. Preserve the current plugin.
    if (mode === '--tui' || (mode === 'all' && requested !== 'latest' && old)) return { version };

    const forceUpstream = upstreamFlag || process.env.DSH_PI_BACKEND_SOURCE === 'upstream';
    const localRef = ref || process.env.DSH_PI_BACKEND_REF;
    if (forceUpstream && localRef) {
        throw new Error('Cannot combine --upstream/DSH_PI_BACKEND_SOURCE=upstream with a local ref');
    }
    // Follow the latest GitHub release by default. A local repo is opt-in via a
    // REF, DSH_PI_BACKEND_REF, DSH_PI_BACKEND_REPO, or DSH_PI_BACKEND_SOURCE=local.
    const localRequested = localRef !== undefined
        || process.env.DSH_PI_BACKEND_SOURCE === 'local'
        || process.env.DSH_PI_BACKEND_REPO !== undefined;
    if (!forceUpstream && localRequested) {
        const local = localPi(localRef);
        if (local) {
            // Never silently overwrite a local Pi repo install when upstream publishes a newer tag.
            const upstreamTag = localRef ? undefined : tryLatestPi();
            if (upstreamTag && newer(upstreamTag.replace(/^v/, ''), local.version)) {
                console.error(
                    `dsh-tui: warning: upstream Pi ${upstreamTag} is newer than local ${local.version} (${local.commit.slice(0, 7)}); `
                    + `keeping local build to avoid losing local changes. Merge upstream into ${local.repo} `
                    + 'or run "dst update --plugins" to switch to upstream.',
                );
            }
            const alreadyActive = old?.source && !old.source.tag && old.source.commit === local.commit;
            if (alreadyActive) {
                console.log(`Pi local ${local.version} (${local.commit.slice(0, 7)}) already active`);
                return { version, changePi: false };
            }
            return { version, local, changePi: true };
        }
    }

    const tag = latestPi();
    const upstreamVersion = tag.replace(/^v/, '');
    const activeUpstream = old?.source?.tag !== undefined;
    if (!old || !activeUpstream || newer(upstreamVersion, old.pi) || old.source.tag !== tag) {
        if (old?.source && !old.source.tag) {
            console.log(`Switching Pi backend from local ${old.pi} to GitHub ${tag}`);
        }
        return { version, tag, changePi: true };
    }
    console.log(`Pi GitHub ${tag}, keeping ${old.pi}`);
    return { version, changePi: false };
}

function prepare(stage, current, old, { version, tag, local, changePi }) {
    if (version === old?.tui && !changePi) return current;
    const candidate = join(stage, 'runtime');
    const copy = (from, to) => cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    const releases = join(root, 'releases');
    const targetCommit = changePi ? local?.commit : old?.source?.commit;
    if (targetCommit) {
        const exact = join(releases, `${version}-pi-${targetCommit}`);
        if (existsSync(exact)) {
            const record = join(exact, 'pi-source.json');
            const cachedSource = existsSync(record) ? json(record) : undefined;
            if (cachedSource?.commit === targetCommit) return exact;
        }
    }
    const cached = existsSync(releases) && readdirSync(releases, { withFileTypes: true })
        .find(item => item.isDirectory() && (item.name === version || item.name.startsWith(`${version}-pi-`)));
    if (version === old?.tui) copy(current, candidate);
    else if (cached) copy(join(releases, cached.name), candidate);
    else installTui(candidate, version);
    if (changePi) installPi(candidate, stage, { tag, local });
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
                if (release === current) {
                    // Switching source (local -> GitHub) for the same commit keeps
                    // the same release name; swap atomically with a backup.
                    const backup = join(stage, 'previous');
                    renameSync(current, backup);
                    try {
                        renameSync(candidate, release);
                    } catch (error) {
                        renameSync(backup, release);
                        throw error;
                    }
                    rmSync(backup, { recursive: true, force: true });
                } else {
                    rmSync(release, { recursive: true, force: true });
                    renameSync(candidate, release);
                }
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
