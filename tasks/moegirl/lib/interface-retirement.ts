import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parse } from 'yaml';
import { type InterfaceSite, interfaceSites, isInterfaceResourceTitle, isInterfaceWidgetTitle } from './interface-deploy.ts';
import { isInterfaceVendorManifest, vendorManifestContains } from './interface-vendor.ts';

const git = promisify(execFile);
const fullCommit = /^[a-f0-9]{40}$/;

function readDefinitionBlobIds(output: string): Set<string> {
	const blobs = new Set<string>();
	const records = output.split('\0');
	for (let i = 0; i + 1 < records.length; i += 2) {
		const match = /^:[0-7]+ [0-7]+ ([a-f0-9]{40}) ([a-f0-9]{40}) [AMDT]$/.exec(records[i].trim());
		if (match) {
			for (const sha of match.slice(1)) {
				if (!/^0+$/.test(sha)) {
					blobs.add(sha);
				}
			}
		}
	}
	return blobs;
}

function readDefinitionBlob(data: Buffer, sha: string, offset: number): { content: string; next: number } {
	const newline = data.indexOf(10, offset);
	const [id, type, size] = data.toString('ascii', offset, newline).split(' ');
	const length = Number(size);
	if (newline < 0 || id !== sha || type !== 'blob' || !Number.isSafeInteger(length) || length < 0 || data[newline + length + 1] !== 10) {
		throw new Error('无法读取界管库历史定义');
	}
	return { content: data.toString('utf8', newline + 1, newline + 1 + length), next: newline + length + 2 };
}

function readHistoricalPublications(data: Buffer, blobs: ReadonlySet<string>, publications: Map<InterfaceSite, Set<string>>): void {
	let offset = 0;
	for (const sha of blobs) {
		const { content, next } = readDefinitionBlob(data, sha, offset);
		offset = next;
		let definition: { _sites?: unknown; _files?: unknown } | null;
		try {
			definition = parse(content) as typeof definition;
		} catch {
			continue; // An unparseable historical blob cannot establish publication.
		}
		if (!Array.isArray(definition?._sites) || !Array.isArray(definition._files)
			|| !definition._sites.every((site) => interfaceSites.includes(site))
			|| !definition._files.every((file) => typeof file === 'string' && file.startsWith('Gadget-') && isInterfaceResourceTitle(`MediaWiki:${file}`))) {
			continue;
		}
		for (const site of definition._sites as InterfaceSite[]) {
			for (const file of definition._files as string[]) {
				publications.get(site)?.add(`MediaWiki:${file}`);
			}
		}
	}
}

/** Read exactly the publish lists that have existed on the upstream master history. */
export async function readHistoricalGadgetPublications(repo: string, snapshot: string): Promise<Map<InterfaceSite, Set<string>>> {
	if (!fullCommit.test(snapshot)) {
		throw new Error('界管库提交 SHA 无效');
	}
	const publications = new Map<InterfaceSite, Set<string>>(interfaceSites.map((site) => [site, new Set()]));
	const { stdout } = await git('git', [
		'log', '--first-parent', '--diff-merges=first-parent', '--raw', '--no-abbrev', '--no-renames', '--format=', '-z',
		snapshot, '--', ':(glob)src/gadgets/*/definition.yaml',
	], { cwd: repo, maxBuffer: 8 * 1024 * 1024 });
	const blobs = readDefinitionBlobIds(stdout);
	if (!blobs.size) {
		return publications;
	}
	const batch = git('git', ['cat-file', '--batch'], { cwd: repo, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 });
	batch.child.stdin?.end(`${[...blobs].join('\n')}\n`);
	const { stdout: data } = await batch;
	readHistoricalPublications(data, blobs, publications);
	return publications;
}

async function readGitFile(repo: string, commit: string, file: string): Promise<string | undefined> {
	try {
		const { stdout } = await git('git', ['show', `${commit}:${file}`], { cwd: repo });
		return stdout;
	} catch {
		return undefined;
	}
}

async function packageAt(repo: string, reference: string, pkg: string, file: string): Promise<boolean> {
	const content = await readGitFile(repo, reference, `${pkg}/artifacts.yaml`);
	if (content === undefined) {
		return false;
	}
	try {
		const files: unknown = parse(content);
		return Array.isArray(files) && files.includes(file)
			&& files.every((name) => typeof name === 'string' && isInterfaceResourceTitle(`MediaWiki:${name}`));
	} catch {
		return false;
	}
}

async function isUpstreamAncestor(repo: string, reference: string, snapshot: string): Promise<boolean> {
	if (!fullCommit.test(reference)) {
		return false;
	}
	try {
		await git('git', ['merge-base', '--is-ancestor', reference, snapshot], { cwd: repo });
		return true;
	} catch {
		return false;
	}
}

export async function verifyHistoricalInterfaceSource(
	repo: string,
	snapshot: string,
	link: string,
	title: string,
	legacyPaths: ReadonlySet<string>,
	legacyCommit?: string,
): Promise<boolean> {
	if (!fullCommit.test(snapshot) || !isInterfaceResourceTitle(title)) {
		return false;
	}
	const file = title.slice('MediaWiki:'.length);
	const generated = /^blob\/([a-f0-9]{40})\/(scripts\/(?:vendor|browserify)\/targets\.yaml)$/.exec(link);
	const generatedTree = /^tree\/master\/(scripts\/(?:vendor|browserify))$/.exec(link);
	const manifestPath = generated?.[2] ?? (generatedTree && `${generatedTree[1]}/targets.yaml`);
	const manifestCommit = generated?.[1] ?? legacyCommit;
	if (manifestPath && isInterfaceVendorManifest(manifestPath) && manifestCommit && await isUpstreamAncestor(repo, manifestCommit, snapshot)) {
		const manifest = await readGitFile(repo, manifestCommit, manifestPath);
		try {
			return manifest !== undefined && vendorManifestContains(manifest, manifestPath, file);
		} catch {
			return false;
		}
	}
	const blob = /^blob\/(master|[a-f0-9]{40})\/(src\/(?:gadgets|global|groups)\/[\w@./-]+)$/.exec(link);
	const tree = /^tree\/(master|[a-f0-9]{40})\/(packages\/[\w.-]+)$/.exec(link);
	const ref = blob?.[1] ?? (tree?.[1] === 'master' ? legacyCommit : tree?.[1]);
	const source = blob?.[2] ?? tree?.[2];
	if (!ref || !source || source.split('/').some((part) => !part || part === '.' || part === '..')
		|| blob && !source.endsWith(`/${file}`)) {
		return false;
	}
	if (ref !== 'master' && !await isUpstreamAncestor(repo, ref, snapshot)) {
		return false;
	}
	if (tree) {
		return packageAt(repo, ref, source, file);
	}
	if (ref === 'master' && legacyPaths.has(source)
		|| await readGitFile(repo, ref === 'master' ? snapshot : ref, source) !== undefined) {
		return true;
	}
	// The old deployer sometimes emitted virtual src/gadgets paths for package outputs.
	// Require the exact package manifest at the attribution's historical upstream commit.
	const legacyGadget = /^src\/gadgets\/([\w.-]+)\/[^/]+$/.exec(source)?.[1];
	return !!(ref === 'master' && legacyGadget && legacyGadget !== '.' && legacyGadget !== '..'
		&& legacyCommit && await isUpstreamAncestor(repo, legacyCommit, snapshot)
		&& await packageAt(repo, legacyCommit, `packages/${legacyGadget}`, file));
}

/** Require the same Widget name and an attribution to a real historical source. */
export async function verifyHistoricalWidgetSource(
	repo: string,
	snapshot: string,
	site: InterfaceSite,
	title: string,
	link: string,
	deploymentCommit?: string,
): Promise<boolean> {
	if (!isInterfaceWidgetTitle(title)) {
		return false;
	}
	const source = /^blob\/(master|[a-f0-9]{40})\/widgets\/(zh|commons)\/([A-Za-z][A-Za-z0-9_-]*)$/.exec(link);
	if (!source || title !== `Widget:${source[3]}` || site === 'zh' && source[2] !== 'zh') {
		return false;
	}
	const ref = source[1] === 'master' ? deploymentCommit : source[1];
	if (!ref || !await isUpstreamAncestor(repo, ref, snapshot)) {
		return false;
	}
	const sourcePath = `widgets/${source[2]}/${source[3]}`;
	try {
		const { stdout } = await git('git', ['cat-file', '-t', `${ref}:${sourcePath}`], { cwd: repo });
		return stdout.trim() === 'tree' || source[2] === 'commons'
			&& await readGitFile(repo, ref, sourcePath) === `../zh/${source[3]}`;
	} catch {
		return false;
	}
}
