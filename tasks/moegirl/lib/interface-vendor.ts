import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { parse } from 'yaml';

const git = promisify(execFile);
const commitPattern = /^[a-f0-9]{40}$/;
const manifestPaths = ['scripts/vendor/targets.yaml', 'scripts/browserify/targets.yaml'] as const;
type ManifestPath = typeof manifestPaths[number];
const lockPath = 'package-lock.json';
const modulePattern = /^(?:@[\w.-]+\/)?[\w.-]+$/;

interface Target {
	module: string;
	config: Record<string, unknown>;
}
interface Entry {
	version?: string;
	resolved?: string;
	integrity?: string;
	dependencies?: Record<string, string>;
	optionalDependencies?: Record<string, string>;
	peerDependencies?: Record<string, string>;
}
type Lock = Record<string, Entry>;

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function parseTargets(content: string | undefined, manifest: ManifestPath): Map<string, Target> {
	const targets = new Map<string, Target>();
	if (content === undefined) {
		return targets;
	}
	const items: unknown = parse(content);
	if (!Array.isArray(items)) {
		throw new Error(`无效的构建产物清单：${manifest}`);
	}
	for (const item of items as unknown[]) {
		const config = record(item);
		const module = config?.[manifest === manifestPaths[0] ? 'moduleName' : 'module'];
		const file = record(config?.gadget)?.fileName;
		if (!config || typeof file !== 'string' || !/^Gadget-[\w.-]+\.(?:js|css)$/.test(file)
			|| typeof module !== 'string' || !modulePattern.test(module) || targets.has(file)) {
			throw new Error(`无法识别构建产物清单：${manifest}`);
		}
		targets.set(file, { module, config });
	}
	return targets;
}

export function isInterfaceVendorManifest(file: string): file is ManifestPath {
	return manifestPaths.some((path) => path === file);
}

export function vendorManifestContains(content: string, manifest: ManifestPath, filename: string): boolean {
	return parseTargets(content, manifest).has(filename);
}

function sorted(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(sorted);
	}
	const object = record(value);
	return object ? Object.fromEntries(Object.keys(object).sort().map((key) => [key, sorted(object[key])])) : value;
}

function resolvePackage(lock: Lock, owner: string, name: string): string | undefined {
	if (!modulePattern.test(name)) {
		return;
	}
	for (let dir = owner; dir;) {
		const nested = `${dir}/node_modules/${name}`;
		if (Object.hasOwn(lock, nested)) {
			return nested;
		}
		const parent = dir.lastIndexOf('/node_modules/');
		dir = parent === -1 ? '' : dir.slice(0, parent);
	}
	const root = `node_modules/${name}`;
	return Object.hasOwn(lock, root) ? root : undefined;
}

function lockSignature(lock: Lock, roots: string[], recursive: boolean): unknown[] | undefined {
	const main = resolvePackage(lock, '', roots[0]);
	if (!main || !lock[main].version) {
		return;
	}
	const identity = (file: string): string => {
		const { version, resolved, integrity } = lock[file];
		const module = file.slice(file.lastIndexOf('node_modules/') + 'node_modules/'.length);
		// Mirrors with the same integrity deliver the same tarball.
		return JSON.stringify([module, version, integrity || resolved]);
	};
	const installedRoots = roots.flatMap((name) => {
		const file = resolvePackage(lock, '', name);
		return file ? [file] : [];
	});
	const pending = [...installedRoots];
	const seen = new Set<string>();
	const graph = new Set<string>();
	while (pending.length) {
		const file = pending.pop();
		if (!file || seen.has(file)) {
			continue;
		}
		seen.add(file);
		const owner = identity(file);
		graph.add(owner);
		if (recursive) {
			const { dependencies, optionalDependencies, peerDependencies } = lock[file];
			for (const name of Object.keys({ ...dependencies, ...optionalDependencies, ...peerDependencies })) {
				const child = resolvePackage(lock, file, name);
				if (child) {
					graph.add(JSON.stringify([owner, name, identity(child)]));
					if (!seen.has(child)) {
						pending.push(child);
					}
				}
			}
		}
	}
	return [installedRoots.map(identity), [...graph].sort()];
}

async function readGitFile(repo: string, sha: string, file: string): Promise<string | undefined> {
	try {
		return (await git('git', ['show', `${sha}:${file}`], { cwd: repo, maxBuffer: 20 * 1024 * 1024 })).stdout;
	} catch (error) {
		if (error instanceof Error && /(?:does not exist in|exists on disk, but not in)/.test(error.message)) {
			return;
		}
		throw error;
	}
}

function builders(manifest: ManifestPath): string[] {
	const paths = manifest === manifestPaths[0] ? ['scripts/vendor/index.js']
		: ['scripts/browserify/index.js', 'scripts/browserify/buildInputCode.js', 'scripts/modules/minify-stream.js'];
	return ['scripts/modules/gadgetArtifact.js', ...paths];
}

function browserifyDependencies(config: Record<string, unknown>): string[] {
	const removed = Array.isArray(config.removePlugins) ? config.removePlugins as unknown[] : [];
	return ['browserify', 'unassertify', 'envify', 'terser',
		...['esmify', 'common-shakeify', 'browser-pack-flat'].filter((plugin) => !removed.includes(plugin === 'browser-pack-flat' ? `${plugin}/plugin` : plugin))];
}

// Compute recipe, lock and builder signatures independently of history traversal.
async function readManifestSignatures(repo: string, manifest: ManifestPath, rev: string): Promise<Map<string, string>> {
	const [recipe, lockText, build] = await Promise.all([
		readGitFile(repo, rev, manifest),
		readGitFile(repo, rev, lockPath),
		git('git', ['ls-tree', '-r', rev, '--', ...builders(manifest)], { cwd: repo }),
	]);
	const lock = record(lockText === undefined ? undefined : JSON.parse(lockText))?.packages as Lock | undefined;
	const answer = new Map<string, string>();
	if (!lock) {
		return answer;
	}
	for (const [filename, { module, config }] of parseTargets(recipe, manifest)) {
		const browserify = manifest === manifestPaths[1];
		const dependencies = browserify ? browserifyDependencies(config) : [];
		const match = lockSignature(lock, [module, ...dependencies], browserify);
		if (match) {
			answer.set(filename, createHash('sha256').update(JSON.stringify([sorted(config), match, build.stdout])).digest('hex'));
		}
	}
	return answer;
}

/** Trace the particular manifest row, relevant package versions and production builder. */
export async function createInterfaceVendorReader(repo: string, snapshot: string) {
	if (!commitPattern.test(snapshot)) {
		throw new Error('界管库提交 SHA 无效');
	}
	const tracked = await Promise.all(manifestPaths.map(async (manifest) => {
		const targets = parseTargets(await readGitFile(repo, snapshot, manifest), manifest);
		return { manifest, targets };
	}));
	const signatures = new Map<string, Promise<Map<string, string>>>();
	const history = new Map<ManifestPath, Promise<string[]>>();
	const ownership = new Map<string, ManifestPath>();
	for (const { manifest, targets } of tracked) {
		for (const title of targets.keys()) {
			if (ownership.has(title)) {
				throw new Error(`同名依赖产物：${title}`);
			}
			ownership.set(title, manifest);
		}
	}

	function at(manifest: ManifestPath, rev: string): Promise<Map<string, string>> {
		const key = `${manifest}:${rev}`;
		const cached = signatures.get(key);
		if (cached) {
			return cached;
		}
		const pending = readManifestSignatures(repo, manifest, rev);
		signatures.set(key, pending);
		return pending;
	}
	return async (title: string) => {
		const file = title.replace(/^MediaWiki:/, '');
		const manifest = ownership.get(file);
		if (!manifest) {
			return;
		}
		let commits = history.get(manifest);
		if (!commits) {
			commits = git('git', ['log', '--first-parent', '--diff-merges=first-parent', '--format=%H %P', snapshot,
				'--', manifest, lockPath, ...builders(manifest)], { cwd: repo, maxBuffer: 4 * 1024 * 1024 })
				.then(({ stdout }) => stdout.trim().split('\n').filter(Boolean));
			history.set(manifest, commits);
		}
		const expected = (await at(manifest, snapshot)).get(file);
		if (!expected) {
			return;
		}
		for (const line of await commits) {
			const [rev, parent] = line.split(' ');
			if (!commitPattern.test(rev) || parent && !commitPattern.test(parent)) {
				throw new Error('无法读取依赖产物的 Git 历史');
			}
			const before = parent ? (await at(manifest, parent)).get(file) : undefined;
			if (before !== expected) {
				return { commit: rev, manifest };
			}
		}
	};
}
