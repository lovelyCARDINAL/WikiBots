import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const historyFile = 'src/global/zh/GHIAHistory.json';
const commitId = /^[a-f0-9]{40}$/;
const stylesheet = /\.(?:css|s[ac]ss|less)$/;

/** Exclude tests and docs; include the tracked inputs to the production builder for this artifact. */
export async function interfaceArtifactSourcePaths(repo: string, title: string, pkg: string): Promise<string[]> {
	if (!/^packages\/[\w.-]+$/.test(pkg) || !/\.(?:js|css)$/.test(title)) {
		return [];
	}
	const css = title.endsWith('.css');
	const { stdout } = await run('git', ['--literal-pathspecs', 'ls-files', '-z', '--', pkg], { cwd: repo });
	const files = stdout.split('\0').filter(Boolean);
	const separateCss = files.includes(`${pkg}/scripts/build-css.js`);
	return files.filter((file) => {
		const relative = file.slice(pkg.length + 1);
		if (css && separateCss) {
			return relative === 'scripts/build-css.js' || relative.startsWith('src/css/') && stylesheet.test(relative);
		}
		if (relative === 'scripts/build.js' || relative === 'scripts/vueSfcPlugin.js' || !css && relative === 'rollup.config.js') {
			return true;
		}
		if (!relative.startsWith('src/') || /(?:^|\/)(?:tests?|__tests__|__mocks__)(?:\/|\.)|\.(?:test|spec)\.|\.d\.ts$/.test(relative)) {
			return false;
		}
		return css ? stylesheet.test(relative) || relative.endsWith('.vue') : !separateCss || !stylesheet.test(relative);
	});
}

interface HistoryEntry {
	sha: string;
	date: number;
	count: number;
}

function scanHistory(text: string): Map<string, HistoryEntry> {
	const parsed: unknown = JSON.parse(text);
	const result = new Map<string, HistoryEntry>();
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new Error('无效的 GHIAHistory.json');
	}
	for (const [owner, entries] of Object.entries(parsed)) {
		if (!Array.isArray(entries)) {
			continue;
		}
		for (const row of entries as unknown[]) {
			if (!row || typeof row !== 'object' || !('commit' in row) || typeof row.commit !== 'string' || !commitId.test(row.commit)
				|| !('datetime' in row) || typeof row.datetime !== 'string'
				|| !('changedFiles' in row) || typeof row.changedFiles !== 'number' || !Number.isSafeInteger(row.changedFiles) || row.changedFiles < 0) {
				continue;
			}
			const date = Date.parse(row.datetime);
			if (Number.isFinite(date)) {
				result.set(JSON.stringify([owner, row.commit]), { sha: row.commit, date, count: row.changedFiles });
			}
		}
	}
	return result;
}

/** Credit actual contribution records, not the bot commit that serializes the ledger. */
export async function interfaceHistoryContributor(repo: string, snapshot: string, incoming: string, previous?: string): Promise<string | undefined> {
	if (!commitId.test(snapshot)) {
		throw new Error('界管库历史查询提交 SHA 无效');
	}
	let baseline = previous;
	if (baseline === undefined) {
		const { stdout } = await run('git', ['--literal-pathspecs', 'log', '-2', '--format=%H', snapshot, '--', historyFile], { cwd: repo });
		const prior = stdout.trim().split('\n')[1];
		if (!prior || !commitId.test(prior)) {
			return;
		}
		baseline = (await run('git', ['show', `${prior}:${historyFile}`], { cwd: repo, maxBuffer: 20 * 1024 * 1024 })).stdout;
	}
	const known = scanHistory(baseline);
	const changed = [...scanHistory(incoming)].filter(([key, row]) => {
		const old = known.get(key);
		return !old || row.date !== old.date || row.count !== old.count;
	}).map(([, row]) => row).sort((a, b) => b.date - a.date || a.sha.localeCompare(b.sha));
	for (const sha of new Set(changed.map((row) => row.sha))) {
		try {
			const { stdout } = await run('git', ['cat-file', '-t', sha], { cwd: repo });
			if (stdout.trim() !== 'commit') {
				continue;
			}
			await run('git', ['merge-base', '--is-ancestor', sha, snapshot], { cwd: repo });
			return sha;
		} catch (error) {
			if (!(error instanceof Error && 'code' in error && (error.code === 1 || error.code === 128))) {
				throw error;
			}
		}
	}
}
