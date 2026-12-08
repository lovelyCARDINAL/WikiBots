import { execFile } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

type ChineseVariant = 'zh-Hans' | 'zh-Hant';

const script = fileURLToPath(new URL('../../../scripts/language-tag-cjc.py', import.meta.url));

/** Score all candidates together; the local Python worker loads the model only once. */
export async function classifyChineseCandidates(texts: readonly string[]): Promise<Array<ChineseVariant | null>> {
	if (!texts.length) {
		return [];
	}
	const input = JSON.stringify(texts);
	const output = await new Promise<string>((resolve, reject) => {
		let inputError: Error | undefined;
		const child = execFile('python3', [script], {
			env: { PATH: process.env.PATH },
			maxBuffer: Math.max(64 * 1024, 10 * texts.length + 1),
			timeout: 10 * 60 * 1000,
		}, (error, stdout) => {
			if (error || inputError) {
				reject(new Error('CJC 本地分类失败，请检查 Python 和固定版本依赖安装。', { cause: error ?? inputError }));
			} else {
				resolve(stdout);
			}
		});
		child.stdin?.on('error', (error) => {
			inputError = error;
		});
		child.stdin?.end(input);
	});
	const labels: unknown = JSON.parse(output);
	if (!Array.isArray(labels) || labels.length !== texts.length
		|| labels.some((label) => label !== null && label !== 'zh-Hans' && label !== 'zh-Hant')) {
		throw new Error('CJC 分类结果无效或数量不匹配。');
	}
	return labels as Array<ChineseVariant | null>;
}
