// Tests of the plugin build: the adapter (standard-plugin.mjs), the generator's resolver, the build
// and the drift check (build-plugin.mjs). Run with `node --test scripts/*.test.mjs`.
//
// The tests that build a package need the generator of @athenode/cli; where it cannot be resolved
// (`npm ci` not run) they are skipped, and the others still run.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildShowcase, checkShowcase, DAEMON_MCP_URL, daemonServer, dropUnscopedBash, hideFromSkillsCli, main, resolveGenerator } from './build-plugin.mjs';
import { loadStandardPlugin } from './standard-plugin.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PIN = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).devDependencies['@athenode/cli'];
const PLUGIN_DIR = 'plugins/claude-code';
const MARKETPLACE_FILE = '.claude-plugin/marketplace.json';

const temporary = [];
after(() => {
    for (const dir of temporary) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function tempDir() {
    const dir = mkdtempSync(join(tmpdir(), 'athenode-plugin-test-'));
    temporary.push(dir);
    return dir;
}

function write(root, path, content) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
}

const document = (name, extra, body) => `---\nname: ${name}\ndescription: Use when ${name} is needed.\n${extra}---\n\n${body}`;
const STDIO = { type: 'stdio', command: 'npx', args: ['-y', 'some-server'] };

/** A plugin directory: `skills` and `agents` map a name to a body, or to a whole file with `{raw}`. */
function fixture({ skills = { 'atn-one': 'Body of one.\n' }, agents = { helper: 'Prompt of helper.\n' }, servers = { local: STDIO }, pin = PIN, version = '1.2.3', readme = '# Fixture\n', icon = 'PNG' } = {}) {
    const root = join(tempDir(), 'plugin');
    write(root, 'package.json', JSON.stringify({ name: 'fixture', version, devDependencies: { '@athenode/cli': pin } }));
    if (readme !== null) {
        write(root, 'docs/plugin-readme.md', readme);
    }
    if (icon !== null) {
        write(root, 'assets/icon.png', icon);
    }
    for (const [name, body] of Object.entries(skills)) {
        write(root, `skills/${name}/SKILL.md`, typeof body === 'string' ? document(name, '', body) : body.raw);
    }
    for (const [name, body] of Object.entries(agents)) {
        write(root, `subagents/${name}.md`, typeof body === 'string' ? document(name, '', body) : body.raw);
    }
    write(root, 'mcp.json', JSON.stringify({ mcpServers: servers }));
    return root;
}

/** A stand-in for the @athenode/cli package: a manifest with a version and a module that says where it was loaded from. */
function fakeCli(dir, version, marker) {
    write(dir, 'package.json', JSON.stringify({
        name: '@athenode/cli',
        version,
        exports: { './plugin': './dist/plugin/index.js', './package.json': './package.json' },
    }));
    write(dir, 'dist/plugin/index.js', `exports.marker = ${JSON.stringify(marker)};\nexports.buildPluginPackage = () => { throw new Error('a stand-in'); };\n`);
}

const text = (files, path) => files.get(path).toString('utf8');

describe('the adapter', () => {
    test('takes the metadata from the frontmatter without the name, per-target blocks included', () => {
        const root = fixture({
            skills: {
                'atn-one': { raw: '---\nname: atn-one\ndescription: Use when one.\nclaudecode:\n  argument-hint: "[id]"\n  allowed-tools: Read, Bash\ncopilot:\n  allowed-tools:\n    - execute\n---\n\nBody of one.\n' },
            },
        });
        const [skill] = loadStandardPlugin(root).skills;
        assert.equal(skill.name, 'atn-one');
        assert.deepEqual(skill.metadata, {
            description: 'Use when one.',
            claudecode: { 'argument-hint': '[id]', 'allowed-tools': 'Read, Bash' },
            copilot: { 'allowed-tools': ['execute'] },
        });
        assert.deepEqual(skill.files, []);
    });

    test('drops one blank line after the frontmatter, and only one', () => {
        const root = fixture({
            skills: { 'atn-one': { raw: '---\nname: atn-one\ndescription: Use when one.\n---\n\n\nSecond line.\n' } },
            agents: { helper: { raw: '---\nname: helper\ndescription: Use when helping.\n---\nNo blank line.\n' } },
        });
        const plugin = loadStandardPlugin(root);
        assert.equal(plugin.skills[0].content, '\nSecond line.\n');
        assert.equal(plugin.agents[0].content, 'No blank line.\n');
        assert.deepEqual(plugin.agents[0].metadata, { description: 'Use when helping.' });
    });

    test('refuses a file without frontmatter', () => {
        const root = fixture({ agents: { helper: { raw: 'Just a prompt.\n' } } });
        assert.throws(() => loadStandardPlugin(root), /subagents\/helper\.md must start with a YAML frontmatter block/);
    });

    test('refuses a frontmatter that is not a mapping', () => {
        const root = fixture({ agents: { helper: { raw: '---\n- a\n- b\n---\n\nPrompt.\n' } } });
        assert.throws(() => loadStandardPlugin(root), /the frontmatter must be a mapping/);
    });

    test('refuses a file without a name, and a name other than the file name', () => {
        const noName = fixture({ agents: { helper: { raw: '---\ndescription: Use when helping.\n---\n\nPrompt.\n' } } });
        assert.throws(() => loadStandardPlugin(noName), /subagents\/helper\.md: frontmatter name "undefined" must be "helper"/);
        const otherName = fixture({ skills: { 'atn-one': { raw: '---\nname: atn-two\ndescription: Use when one.\n---\n\nBody.\n' } } });
        assert.throws(() => loadStandardPlugin(otherName), /SKILL\.md: frontmatter name "atn-two" must be "atn-one"/);
    });

    test('refuses a missing description and an empty body', () => {
        const noDescription = fixture({ agents: { helper: { raw: '---\nname: helper\n---\n\nPrompt.\n' } } });
        assert.throws(() => loadStandardPlugin(noDescription), /the frontmatter needs a description/);
        const noBody = fixture({ agents: { helper: { raw: '---\nname: helper\ndescription: Use when helping.\n---\n\n' } } });
        assert.throws(() => loadStandardPlugin(noBody), /the body is empty/);
    });

    test('refuses a name that is not a valid path segment', () => {
        const root = fixture({ agents: { Helper_One: 'Prompt.\n' } });
        assert.throws(() => loadStandardPlugin(root), /"Helper_One" is not a valid agent name/);
    });

    test('refuses an extra file in a skill directory, so that a bundle file is never dropped silently', () => {
        const root = fixture();
        write(root, 'skills/atn-one/reference.md', 'More.\n');
        assert.throws(() => loadStandardPlugin(root), /skills\/atn-one: .*only SKILL\.md \(found reference\.md\)/);
    });

    test('refuses a file in skills/ and a file other than <name>.md in subagents/', () => {
        const strayFile = fixture();
        write(strayFile, 'skills/notes.txt', 'x');
        assert.throws(() => loadStandardPlugin(strayFile), /skills\/notes\.txt/);
        const notMarkdown = fixture();
        write(notMarkdown, 'subagents/helper.txt', 'x');
        assert.throws(() => loadStandardPlugin(notMarkdown), /subagents\/helper\.txt: only <name>\.md files belong here/);
    });

    test('maps a stdio and an http server to the shape of the export, with nulls', () => {
        const root = fixture({
            servers: {
                remote: { type: 'http', url: 'https://example.com/mcp', headers: { 'X-Key': 'k' } },
                local: { type: 'stdio', command: 'node', args: ['server.js'], env: { MODE: 'x' } },
                bare: { type: 'stdio', command: 'bare' },
                events: { type: 'sse', url: 'https://example.com/sse' },
            },
        });
        assert.deepEqual(loadStandardPlugin(root).mcpServers, [
            { name: 'bare', transport: 'stdio', command: 'bare', args: [], env: null, url: null, headers: null },
            { name: 'events', transport: 'sse', command: null, args: null, env: null, url: 'https://example.com/sse', headers: null },
            { name: 'local', transport: 'stdio', command: 'node', args: ['server.js'], env: { MODE: 'x' }, url: null, headers: null },
            { name: 'remote', transport: 'http', command: null, args: null, env: null, url: 'https://example.com/mcp', headers: { 'X-Key': 'k' } },
        ]);
    });

    test('refuses a malformed server', () => {
        assert.throws(() => loadStandardPlugin(fixture({ servers: { x: { type: 'pipe' } } })), /server "x": type must be stdio, http or sse/);
        assert.throws(() => loadStandardPlugin(fixture({ servers: { x: { type: 'stdio' } } })), /a stdio server needs a command/);
        assert.throws(() => loadStandardPlugin(fixture({ servers: { x: { type: 'http' } } })), /an http server needs a url/);
        assert.throws(() => loadStandardPlugin(fixture({ servers: { x: { type: 'stdio', command: 'a', args: [1] } } })), /args must be a list of strings/);
        assert.throws(() => loadStandardPlugin(fixture({ servers: { x: { type: 'stdio', command: 'a', env: { A: 1 } } } })), /env must map names to strings/);
    });

    test('names the plugin atn and sorts everything by name', () => {
        const root = fixture({
            skills: { 'atn-two': 'Two.\n', 'atn-one': 'One.\n', 'atn-three': 'Three.\n' },
            agents: { zeta: 'Z.\n', alpha: 'A.\n' },
            servers: { second: STDIO, first: STDIO },
        });
        const plugin = loadStandardPlugin(root);
        assert.equal(plugin.slug, 'atn');
        assert.deepEqual(plugin.skills.map((s) => s.name), ['atn-one', 'atn-three', 'atn-two']);
        assert.deepEqual(plugin.agents.map((a) => a.name), ['alpha', 'zeta']);
        assert.deepEqual(plugin.mcpServers.map((s) => s.name), ['first', 'second']);
        assert.deepEqual(loadStandardPlugin(root), plugin);
    });

    test('reads this repository: eleven atn- skills, ten agents and the athenode server', () => {
        const plugin = loadStandardPlugin(ROOT);
        assert.equal(plugin.slug, 'atn');
        assert.equal(plugin.skills.length, 11);
        assert.ok(plugin.skills.every((skill) => skill.name.startsWith('atn-') && skill.files.length === 0));
        assert.equal(plugin.agents.length, 10);
        assert.deepEqual(plugin.mcpServers.map((server) => server.name), ['athenode']);
        assert.equal(plugin.mcpServers[0].transport, 'http');
        assert.equal(plugin.mcpServers[0].url, 'http://127.0.0.1:3717/api/mcp');
        assert.ok(!('rules' in plugin));
    });
});

describe('the resolver of the generator', () => {
    const installed = (root, version, marker) => fakeCli(join(root, 'node_modules/@athenode/cli'), version, marker);

    test('loads the installed module of the pinned version', () => {
        const root = fixture();
        installed(root, PIN, 'installed');
        const generator = resolveGenerator({ root });
        assert.equal(generator.module.marker, 'installed');
        assert.equal(typeof generator.module.buildPluginPackage, 'function');
        assert.equal(generator.version, PIN);
    });

    test('rejects an installed version other than the pin', () => {
        const root = fixture();
        installed(root, '0.0.1', 'installed');
        assert.throws(() => resolveGenerator({ root }), new RegExp(`is version 0\\.0\\.1, but package\\.json pins ${PIN.replaceAll('.', '\\.')}; run \`npm ci\``));
    });

    test('rejects a generator that is not installed', () => {
        assert.throws(() => resolveGenerator({ root: fixture() }), new RegExp(`@athenode/cli ${PIN.replaceAll('.', '\\.')} is not installed; run \`npm ci\``));
    });

    test('rejects a missing pin and a pin that is not an exact version', () => {
        const root = fixture();
        write(root, 'package.json', JSON.stringify({ name: 'fixture' }));
        assert.throws(() => resolveGenerator({ root }), /must pin @athenode\/cli to an exact version/);
        for (const pin of ['^0.9.1', 'latest', '0.9']) {
            assert.throws(() => resolveGenerator({ root: fixture({ pin }) }), /must pin @athenode\/cli to an exact version/);
        }
    });
});

describe('the command', () => {
    function run(args, root) {
        const out = [];
        const err = [];
        const code = main(args, { root, log: (line) => out.push(line), error: (line) => err.push(line) });
        return { code, out: out.join('\n'), err: err.join('\n') };
    }

    test('a check or a build without the generator fails and writes nothing', () => {
        for (const args of [['--check'], []]) {
            const root = fixture();
            const result = run(args, root);
            assert.equal(result.code, 1);
            assert.match(result.err, /is not installed; run `npm ci`/);
            assert.deepEqual(checkShowcase(root, new Map()), []);
        }
    });

    test('a generator of another version fails the check', () => {
        const root = fixture();
        fakeCli(join(root, 'node_modules/@athenode/cli'), '0.0.1', 'installed');
        const result = run(['--check'], root);
        assert.equal(result.code, 1);
        assert.match(result.err, /is version 0\.0\.1/);
    });

    test('an unknown argument is refused', () => {
        const result = run(['--chekc'], fixture());
        assert.equal(result.code, 1);
        assert.match(result.err, /--chekc/);
    });
});

describe('the drift check', () => {
    const expected = () => new Map([
        [`${PLUGIN_DIR}/.claude-plugin/plugin.json`, Buffer.from('{"name":"atn"}\n')],
        [`${PLUGIN_DIR}/skills/one/SKILL.md`, Buffer.from('One.\n')],
        [MARKETPLACE_FILE, Buffer.from('{"name":"athenode"}\n')],
    ]);

    function written() {
        const root = fixture();
        for (const [path, content] of expected()) {
            write(root, path, content);
        }
        return root;
    }

    test('finds nothing in a tree that holds exactly the built files', () => {
        assert.deepEqual(checkShowcase(written(), expected()), []);
    });

    test('reports a changed byte', () => {
        const root = written();
        write(root, `${PLUGIN_DIR}/skills/one/SKILL.md`, 'One!\n');
        assert.deepEqual(checkShowcase(root, expected()), [`changed: ${PLUGIN_DIR}/skills/one/SKILL.md`]);
    });

    test('reports a difference in line endings, since bytes are compared', () => {
        const root = written();
        write(root, `${PLUGIN_DIR}/skills/one/SKILL.md`, 'One.\r\n');
        assert.deepEqual(checkShowcase(root, expected()), [`changed: ${PLUGIN_DIR}/skills/one/SKILL.md`]);
    });

    test('reports a missing file, the marketplace file included', () => {
        const root = written();
        rmSync(join(root, `${PLUGIN_DIR}/.claude-plugin/plugin.json`));
        rmSync(join(root, MARKETPLACE_FILE));
        assert.deepEqual(checkShowcase(root, expected()), [`missing: ${MARKETPLACE_FILE}`, `missing: ${PLUGIN_DIR}/.claude-plugin/plugin.json`]);
    });

    test('reports a file under the plugin directory that the build does not write', () => {
        const root = written();
        write(root, `${PLUGIN_DIR}/hooks/hooks.json`, '{}\n');
        write(root, `${PLUGIN_DIR}/skills/atn-one/SKILL.md`, 'Old.\n');
        assert.deepEqual(checkShowcase(root, expected()), [`not generated: ${PLUGIN_DIR}/hooks/hooks.json`, `not generated: ${PLUGIN_DIR}/skills/atn-one/SKILL.md`]);
    });
});

describe('pointing Athenode\'s MCP server at the local daemon', () => {
    const plugin = (args) => ({ slug: 'atn', skills: [], agents: [], mcpServers: [{ name: 'athenode', transport: 'stdio', command: 'npx', args, env: null, url: null, headers: null }] });
    const daemon = { name: 'athenode', transport: 'http', command: null, args: null, env: null, url: 'http://127.0.0.1:${ATHENODE_PORT:-3717}/api/mcp', headers: null };

    test('the URL: the daemon on 127.0.0.1, its port overridable through ATHENODE_PORT, no project (bound through the roots)', () => {
        assert.equal(DAEMON_MCP_URL, 'http://127.0.0.1:${ATHENODE_PORT:-3717}/api/mcp');
    });

    test('replaces the stdio launcher of the CLI, whatever its version, with the daemon\'s URL', () => {
        for (const args of [['-y', '@athenode/cli@latest', 'mcp'], ['@athenode/cli@0.1.0', 'mcp'], ['@athenode/cli', 'mcp']]) {
            assert.deepEqual(daemonServer(plugin(args)).mcpServers, [daemon]);
        }
    });

    test('gives the daemon entry of mcp.json (loopback HTTP /api/mcp) the overridable port', () => {
        const http = (url) => ({ slug: 'atn', skills: [], agents: [], mcpServers: [{ name: 'athenode', transport: 'http', command: null, args: null, env: null, url, headers: null }] });
        for (const url of ['http://127.0.0.1:3717/api/mcp', 'http://localhost:3717/api/mcp', 'http://127.0.0.1:4000/api/mcp']) {
            assert.deepEqual(daemonServer(http(url)).mcpServers, [daemon]);
        }
        assert.deepEqual(daemonServer(http('https://example.com/api/mcp')), http('https://example.com/api/mcp'));
    });

    test('leaves other servers, a remote server and the plugin given alone', () => {
        const other = plugin(['-y', '@athenode/cli-extra@latest', 'other@latest']);
        assert.deepEqual(daemonServer(other), other);
        const remote = { slug: 'atn', skills: [], agents: [], mcpServers: [{ name: 'r', transport: 'http', command: null, args: null, env: null, url: 'https://example.com', headers: null }] };
        assert.deepEqual(daemonServer(remote), remote);
        const given = plugin(['@athenode/cli@latest', 'mcp']);
        daemonServer(given);
        assert.deepEqual(given.mcpServers[0].args, ['@athenode/cli@latest', 'mcp']);
    });
});

describe('dropping the unscoped Bash', () => {
    const plugin = (claudecode) => ({ slug: 'atn', skills: [{ name: 's', metadata: { description: 'd', ...(claudecode && { claudecode }) }, content: 'c', files: [] }], agents: [], mcpServers: [] });
    const narrowed = (claudecode) => dropUnscopedBash(plugin(claudecode)).skills[0].metadata;

    test('removes Bash from a comma list and from a list, and keeps a scoped Bash and the rest', () => {
        assert.equal(narrowed({ 'allowed-tools': 'Agent, Bash, Read' }).claudecode['allowed-tools'], 'Agent, Read');
        assert.deepEqual(narrowed({ 'allowed-tools': ['Bash', 'Bash(git status:*)', 'Read'] }).claudecode['allowed-tools'], ['Bash(git status:*)', 'Read']);
        assert.deepEqual(narrowed({ 'allowed-tools': 'Read', model: 'x' }).claudecode, { 'allowed-tools': 'Read', model: 'x' });
    });

    test('drops allowed-tools that held only Bash, leaves a skill without the field alone, and the plugin given', () => {
        assert.deepEqual(narrowed({ 'allowed-tools': 'Bash', 'argument-hint': '[id]' }).claudecode, { 'argument-hint': '[id]' });
        assert.deepEqual(narrowed(null), { description: 'd' });
        const given = plugin({ 'allowed-tools': 'Bash, Read' });
        dropUnscopedBash(given);
        assert.equal(given.skills[0].metadata.claudecode['allowed-tools'], 'Bash, Read');
    });
});

describe('hiding the skills from the skills CLI', () => {
    const plugin = (claudecode) => ({ slug: 'atn', skills: [{ name: 's', metadata: { description: 'd', ...(claudecode && { claudecode }) }, content: 'c', files: [] }], agents: [], mcpServers: [] });
    const hidden = (claudecode) => hideFromSkillsCli(plugin(claudecode)).skills[0].metadata;

    test('marks a skill as internal, with or without a claudecode block, and keeps the rest', () => {
        assert.deepEqual(hidden(null), { description: 'd', claudecode: { metadata: { internal: true } } });
        assert.deepEqual(hidden({ model: 'x', metadata: { author: 'a' } }).claudecode, { model: 'x', metadata: { author: 'a', internal: true } });
    });

    test('leaves the plugin given', () => {
        const given = plugin({ model: 'x' });
        hideFromSkillsCli(given);
        assert.deepEqual(given.skills[0].metadata.claudecode, { model: 'x' });
    });
});

describe('the build', () => {
    let generator = null;
    let skip = false;
    try {
        generator = resolveGenerator();
    } catch (cause) {
        skip = cause.message;
    }

    test('writes the marketplace file and files under the plugin directory, nothing else', { skip }, () => {
        const files = buildShowcase(fixture(), generator);
        assert.deepEqual([...files.keys()].sort(), [
            MARKETPLACE_FILE,
            `${PLUGIN_DIR}/.claude-plugin/icon.png`,
            `${PLUGIN_DIR}/.claude-plugin/plugin.json`,
            `${PLUGIN_DIR}/.mcp.json`,
            `${PLUGIN_DIR}/README.md`,
            `${PLUGIN_DIR}/agents/helper.md`,
            `${PLUGIN_DIR}/skills/one/SKILL.md`,
        ]);
        assert.ok([...files.values()].every((content) => Buffer.isBuffer(content)));
    });

    test('names the plugin atn, with the descriptive fields and package.json\'s version', { skip }, () => {
        const manifest = JSON.parse(text(buildShowcase(fixture(), generator), `${PLUGIN_DIR}/.claude-plugin/plugin.json`));
        assert.equal(manifest.name, 'atn');
        assert.match(manifest.description, /^Athenode's spec-driven development workflow/);
        assert.deepEqual(manifest.author, { name: 'Athenode', url: 'https://athenode.com' });
        assert.equal(manifest.homepage, 'https://athenode.com');
        assert.equal(manifest.repository, 'https://github.com/Athenode-SDD/athenode-plugin');
        assert.equal(manifest.license, 'Apache-2.0');
        assert.deepEqual(manifest.keywords, ['spec-driven-development', 'specifications', 'workflow', 'athenode']);
        assert.equal(manifest.version, '1.2.3');
    });

    test('shows the plugin as Athenode and carries the directory\'s listing fields', { skip }, () => {
        const manifest = JSON.parse(text(buildShowcase(fixture(), generator), `${PLUGIN_DIR}/.claude-plugin/plugin.json`));
        assert.deepEqual(Object.keys(manifest).slice(0, 2), ['name', 'displayName']);
        assert.equal(manifest.name, 'atn');
        assert.equal(manifest.displayName, 'Athenode');
        assert.equal(manifest.icon, './.claude-plugin/icon.png');
        assert.equal(manifest.documentationUrl, 'https://athenode.com/docs');
        assert.equal(manifest.supportUrl, 'https://athenode.com/docs/troubleshooting');
        assert.equal(manifest.privacyPolicyUrl, 'https://athenode.com/privacy');
        assert.equal(manifest.termsOfServiceUrl, 'https://athenode.com/terms');
    });

    test('copies docs/plugin-readme.md into the plugin as README.md', { skip }, () => {
        assert.equal(text(buildShowcase(fixture({ readme: '# Read me\n' }), generator), `${PLUGIN_DIR}/README.md`), '# Read me\n');
    });

    test('copies assets/icon.png into the plugin as .claude-plugin/icon.png', { skip }, () => {
        assert.equal(text(buildShowcase(fixture({ icon: 'icon bytes' }), generator), `${PLUGIN_DIR}/.claude-plugin/icon.png`), 'icon bytes');
    });

    test('drops the unscoped Bash from a skill\'s allowed-tools in the package', { skip }, () => {
        const root = fixture({
            skills: { 'atn-one': { raw: '---\nname: atn-one\ndescription: Use when one.\nclaudecode:\n  allowed-tools: Agent, Bash, Read\n---\n\nBody of one.\n' } },
        });
        const skill = text(buildShowcase(root, generator), `${PLUGIN_DIR}/skills/one/SKILL.md`);
        const frontmatter = skill.slice(0, skill.indexOf('\n---\n'));
        assert.match(frontmatter, /allowed-tools: .*Agent, Read/);
        assert.doesNotMatch(frontmatter, /Bash/);
    });

    test('fails without a README source, an icon or a major.minor.patch version', { skip }, () => {
        assert.throws(() => buildShowcase(fixture({ readme: null }), generator), /docs\/plugin-readme\.md is missing/);
        assert.throws(() => buildShowcase(fixture({ icon: null }), generator), /assets\/icon\.png is missing/);
        assert.throws(() => buildShowcase(fixture({ version: null }), generator), /must hold the plugin's version/);
        assert.throws(() => buildShowcase(fixture({ version: '1.0' }), generator), /must hold the plugin's version/);
    });

    test('writes Athenode\'s MCP server as the daemon\'s http URL in the package, with ${ATHENODE_PORT:-3717}', { skip }, () => {
        const servers = { athenode: { type: 'stdio', command: 'npx', args: ['-y', '@athenode/cli@latest', 'mcp'] } };
        const mcp = JSON.parse(text(buildShowcase(fixture({ servers }), generator), `${PLUGIN_DIR}/.mcp.json`));
        assert.deepEqual(mcp.mcpServers.athenode, { type: 'http', url: 'http://127.0.0.1:${ATHENODE_PORT:-3717}/api/mcp' });
    });

    test('lists exactly one plugin, atn, in the marketplace athenode', { skip }, () => {
        const marketplace = JSON.parse(text(buildShowcase(fixture(), generator), MARKETPLACE_FILE));
        assert.equal(marketplace.name, 'athenode');
        assert.deepEqual(marketplace.owner, { name: 'Athenode', url: 'https://athenode.com' });
        assert.equal(marketplace.plugins.length, 1);
        assert.equal(marketplace.plugins[0].name, 'atn');
        assert.equal(marketplace.plugins[0].source, './plugins/claude-code');
        assert.match(marketplace.plugins[0].description, /^Athenode's spec-driven development workflow/);
    });

    test('rewrites a name in backticks or after a slash, and nowhere else', { skip }, () => {
        const root = fixture({
            skills: {
                'atn-one': 'Invoke `atn-two`, or type /atn-two. In prose atn-two stays. Spawn `helper`.\n',
                'atn-two': 'Two.\n',
            },
        });
        const files = buildShowcase(root, generator);
        const skill = text(files, `${PLUGIN_DIR}/skills/one/SKILL.md`);
        assert.match(skill, /^---\nname: one\n/);
        assert.match(skill, /Invoke `atn:two`, or type \/atn:two\. In prose atn-two stays\. Spawn `atn:helper`\./);
        assert.ok(files.has(`${PLUGIN_DIR}/skills/two/SKILL.md`));
    });

    test('takes the frontmatter Claude Code reads from the claudecode block', { skip }, () => {
        const root = fixture({
            skills: {
                'atn-one': { raw: '---\nname: atn-one\ndescription: Use when one.\nclaudecode:\n  argument-hint: "[id]"\ncopilot:\n  argument-hint: "[other]"\n---\n\nBody of one.\n' },
            },
        });
        const skill = text(buildShowcase(root, generator), `${PLUGIN_DIR}/skills/one/SKILL.md`);
        const frontmatter = skill.slice(0, skill.indexOf('\n---\n'));
        assert.match(frontmatter, /argument-hint: .*\[id\]/);
        assert.match(frontmatter, /\nmetadata:\n  internal: true$/);
        assert.doesNotMatch(frontmatter, /copilot|other/);
        assert.ok(skill.endsWith('\n---\n\nBody of one.\n') || skill.endsWith('\n---\nBody of one.\n'));
    });

    test('fails when dropping the atn- prefix gives two skills one name', { skip }, () => {
        const root = fixture({ skills: { 'atn-one': 'One.\n', one: 'Plain one.\n' } });
        assert.throws(() => buildShowcase(root, generator), /the generator did not package the standard plugin as it is/);
    });

    test('packages a server with a ${VAR} in the command, which Claude Code expands in every field', { skip }, () => {
        const root = fixture({ servers: { local: { type: 'stdio', command: '${TOOLS_DIR}/server', args: [] } } });
        const files = buildShowcase(root, generator);
        assert.equal(JSON.parse(text(files, `${PLUGIN_DIR}/.mcp.json`)).mcpServers.local.command, '${TOOLS_DIR}/server');
    });

    test('builds this repository: prefix-free skills, renamed references, no rules and no hook', { skip }, () => {
        const files = buildShowcase(ROOT, generator);
        const paths = [...files.keys()];
        assert.equal(paths.length, 26);
        assert.ok(paths.every((path) => path === MARKETPLACE_FILE || path.startsWith(`${PLUGIN_DIR}/`)));
        const skills = paths.filter((path) => path.startsWith(`${PLUGIN_DIR}/skills/`)).map((path) => path.split('/')[3]).sort();
        assert.deepEqual(skills, ['apply', 'database-init', 'db-gateway', 'decompose', 'manage', 'mindmap', 'server-init', 'settings', 'ssh-gateway', 'todo-dequeue', 'todo-enqueue']);
        assert.equal(paths.filter((path) => path.startsWith(`${PLUGIN_DIR}/agents/`)).length, 10);

        assert.match(readFileSync(join(ROOT, 'skills/atn-mindmap/SKILL.md'), 'utf8'), /`atn-apply`/);
        const mindmap = text(files, `${PLUGIN_DIR}/skills/mindmap/SKILL.md`);
        assert.match(mindmap, /`atn:apply`/);
        assert.doesNotMatch(mindmap, /`atn-apply`/);

        assert.ok(!paths.some((path) => /hook|rules|CLAUDE\.md|AGENTS\.md/i.test(path)));
        for (const path of paths.filter((path) => path.endsWith('/SKILL.md'))) {
            const frontmatter = text(files, path).split('\n---\n')[0];
            assert.doesNotMatch(frontmatter, /allowed-tools:.*\bBash\b(?!\()/, path);
        }
        const rules = readFileSync(join(ROOT, 'rules/athenode.md'), 'utf8').split('\n').find((line) => line.trim().length > 40);
        assert.ok([...files.values()].every((content) => !content.toString('utf8').includes(rules)));

        // The standard plugin names the daemon at its default port; the package makes the port overridable.
        assert.deepEqual(JSON.parse(readFileSync(join(ROOT, 'mcp.json'), 'utf8')).mcpServers.athenode, { type: 'http', url: 'http://127.0.0.1:3717/api/mcp' });
        assert.deepEqual(JSON.parse(text(files, `${PLUGIN_DIR}/.mcp.json`)).mcpServers, { athenode: { type: 'http', url: 'http://127.0.0.1:${ATHENODE_PORT:-3717}/api/mcp' } });

        const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
        assert.equal(pkg.name, 'athenode-plugin');
        const manifest = JSON.parse(text(files, `${PLUGIN_DIR}/.claude-plugin/plugin.json`));
        assert.equal(manifest.name, 'atn');
        assert.equal(manifest.version, pkg.version);
        assert.equal(manifest.repository, 'https://github.com/Athenode-SDD/athenode-plugin');
    });

    test('pins this repository\'s generator to @athenode/cli 0.10.7 at plugin version 1.2.0 or later, with no CLI-pin hook', () => {
        const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
        const [major, minor, patch] = pkg.version.split('.').map(Number);
        assert.ok(major > 1 || (major === 1 && minor >= 2), `version ${pkg.version} must be at least 1.2.0`);
        assert.ok(Number.isInteger(patch));
        assert.equal(pkg.scripts.prepare, undefined, 'no prepare script setting the hooks path');
        assert.equal(pkg.scripts['update-cli'], undefined);
        assert.equal(existsSync(join(ROOT, '.githooks', 'pre-commit')), false);
        assert.equal(existsSync(join(ROOT, 'scripts', 'update-cli.mjs')), false);
        const [cliMajor, cliMinor, cliPatch] = PIN.split('.').map(Number);
        assert.ok(cliMajor > 0 || cliMinor > 10 || (cliMinor === 10 && cliPatch >= 7), `@athenode/cli ${PIN} must be at least 0.10.7`);
    });

    test('is deterministic', { skip }, () => {
        const first = buildShowcase(ROOT, generator);
        const second = buildShowcase(ROOT, generator);
        assert.deepEqual([...first.keys()], [...second.keys()]);
        assert.ok([...first].every(([path, content]) => content.equals(second.get(path))));
    });

    test('the committed package equals what the generator builds', { skip }, () => {
        assert.deepEqual(checkShowcase(ROOT, buildShowcase(ROOT, generator)), []);
    });
});
