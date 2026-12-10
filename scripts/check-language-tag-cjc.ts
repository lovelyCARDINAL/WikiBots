import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { classifyChineseCandidates, createChineseClassifier } from '../tasks/moegirl/lib/language-tag-cjc.ts';

const cjcModule = 'tasks/moegirl/lib/language-tag-cjc.ts';
const cjcRules = 'tasks/moegirl/lib/language-tag-incremental.ts';
const snapshot = 'data/moegirl/language-tags.json';
const modelFile = 'core/src/main/resources/com/jlpka/cjclassifier/cjlogprobs.gz';
const git = 'https://api.github.com/repos/jlpka/cjclassifier/commits';
const raw = 'https://raw.githubusercontent.com/jlpka/cjclassifier';
const latest = 'https://pypi.org/pypi/cjclassifier/json';
const versionPattern = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/u;

const digest = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

export function isNewerStableModel(candidate: string, current: string): boolean {
	if (!versionPattern.test(candidate) || !versionPattern.test(current)) {
		return false;
	}
	const before = current.split('.').map(Number);
	for (const [i, part] of candidate.split('.').map(Number).entries()) {
		if (part !== before[i]) {
			return part > before[i];
		}
	}
	return false;
}

async function fetchChecked(url: string): Promise<Response> {
	const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(30_000) });
	if (!response.ok) {
		throw new Error(`CJC 上游请求失败：HTTP ${response.status}（${new URL(url).hostname}）`);
	}
	return response;
}

interface Release {
	info?: { version?: string };
	urls?: Array<{ filename?: string; url?: string; digests?: { sha256?: string } }>;
}

async function getWheelModel(release: Release, version: string): Promise<Buffer> {
	const wheel = release.urls?.find(({ filename }) => filename === `cjclassifier-${version}-py3-none-any.whl`);
	const wheelUrl = new URL(wheel?.url ?? 'about:blank');
	const wheelSha = wheel?.digests?.sha256 ?? '';
	if (wheelUrl.origin !== 'https://files.pythonhosted.org' || wheelUrl.username || wheelUrl.password || !/^[a-f0-9]{64}$/u.test(wheelSha)) {
		throw new Error(`CJC ${version} 缺少可校验的通用 wheel。`);
	}
	const bytes = Buffer.from(await (await fetchChecked(wheelUrl.href)).arrayBuffer());
	if (digest(bytes) !== wheelSha) {
		throw new Error('上游 CJC wheel 校验失败。');
	}
	const dir = await mkdtemp(join(tmpdir(), 'wikibots-cjc-'));
	try {
		const path = join(dir, 'model.whl');
		await writeFile(path, bytes);
		// Read a single data member; never install or execute the Python package.
		const { stdout } = await promisify(execFile)('unzip', ['-p', path, 'cjclassifier/cjlogprobs.gz'], {
			encoding: 'buffer',
			maxBuffer: 16 * 1024 * 1024,
			timeout: 30_000,
		});
		return stdout;
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

function replaceExactly(source: string, old: string, replacement: string): string {
	if (source.split(old).length !== 2) {
		throw new Error('CJC 固定值格式变更，停止自动更新。');
	}
	return source.replace(old, replacement);
}

async function main(): Promise<void> {
	const source = await readFile(cjcModule, 'utf8');
	const version = /const modelVersion = '(\d+\.\d+\.\d+)'/u.exec(source)?.[1];
	const sha = /const modelSha256 = '([a-f0-9]{64})'/u.exec(source)?.[1];
	const commit = /const modelCommit = '([a-f0-9]{40})'/u.exec(source)?.[1];
	if (!version || !sha || !commit) {
		throw new Error('无法读取 CJC 模型锁定信息。');
	}
	const release = await (await fetchChecked(latest)).json() as Release;
	const next = release.info?.version;
	if (!next || !versionPattern.test(next)) {
		throw new Error('未取得 CJC 正式版本号。');
	}
	if (!isNewerStableModel(next, version)) {
		console.log(`CJC ${version} 已是当前正式版。`);
		return;
	}
	const bytes = await getWheelModel(release, next);
	const nextSha = digest(bytes);
	if (nextSha === sha) {
		console.log(`CJC ${next} 的模型数据未变，不开 PR。`);
		return;
	}
	const commits = await (await fetchChecked(`${git}?path=${encodeURIComponent(modelFile)}&per_page=1`)).json() as Array<{ sha?: string }>;
	const nextCommit = Array.isArray(commits) ? commits[0]?.sha : undefined;
	if (!nextCommit || !/^[a-f0-9]{40}$/u.test(nextCommit)) {
		throw new Error('没有找到 CJC 模型的上游提交。');
	}
	const canonical = Buffer.from(await (await fetchChecked(`${raw}/${nextCommit}/${modelFile}`)).arrayBuffer());
	if (digest(canonical) !== nextSha) {
		throw new Error('PyPI 正式版数据与 GitHub 当前模型不一致，未开 PR。');
	}
	const classify = createChineseClassifier(gunzipSync(bytes, { maxOutputLength: 32 * 1024 * 1024 }).toString('utf8'));
	const saved = JSON.parse(await readFile(snapshot, 'utf8')) as { findings: Record<string, Array<{ language: string; snippet: string }>> };
	const texts = [...new Set(Object.values(saved.findings).flatMap((rows) => rows.filter(({ language }) => language === 'ja').map(({ snippet }) => snippet)))];
	if (!texts.length) {
		throw new Error('报告快照没有可供模型对照的日语样本。');
	}
	const old = await classifyChineseCandidates(texts);
	const changes = texts.filter((text, i) => classify(text) !== old[i]).length;

	const nextSource = replaceExactly(replaceExactly(replaceExactly(source,
		`const modelVersion = '${version}'`,
		`const modelVersion = '${next}'`),
	`const modelCommit = '${commit}'`,
	`const modelCommit = '${nextCommit}'`),
	`const modelSha256 = '${sha}'`,
	`const modelSha256 = '${nextSha}'`);
	const rules = await readFile(cjcRules, 'utf8');
	const nextRules = replaceExactly(rules, `-cjc-${version}'`, `-cjc-${next}'`);
	await writeFile(cjcModule, nextSource);
	await writeFile(cjcRules, nextRules);
	console.log(`CJC ${version} → ${next}：对照 ${texts.length} 项，${changes} 项分类变化。`);
	if (process.env.GITHUB_OUTPUT) {
		await appendFile(process.env.GITHUB_OUTPUT, `current=${version}\nversion=${next}\ncompared=${texts.length}\nchanged=${changes}\n`);
	}
}

if (import.meta.main) {
	await main();
}
