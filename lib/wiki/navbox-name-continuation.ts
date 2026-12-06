import { appendFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { getRepoFile, putRepoFile } from '#lib/api/githubContents.ts';
import { createNoteTAContinuation, type NoteTAContinuation } from './language-conversion/continuation.ts';

export function getNavboxNameContinuation(site: 'moegirl' | 'qiuwen'): NoteTAContinuation | undefined {
	const attempt = process.env.NAVBOX_NAME_ATTEMPT;
	const from = process.env.NAVBOX_NAME_FROM;
	const output = process.env.GITHUB_OUTPUT;
	if (!attempt && !from) {
		return;
	}
	if (!attempt || !output) {
		throw new Error('Missing Navbox continuation environment');
	}
	const path = `data/navbox-name/${site}.json`;
	return createNoteTAContinuation({
		attempt,
		from,
		now: () => performance.now(),
		read: () => getRepoFile(path),
		write: (content, sha) => putRepoFile(path, { content, sha, message: `chore: update ${site} Navbox checkpoint` }),
		signal: (owner) => appendFile(output, `navbox_name_resume=${owner}\n`),
	});
}

export async function processNavboxNameBatches(
	continuation: NoteTAContinuation,
	discover: () => Promise<number[]>,
	apply: (pageIds: number[], canStart: () => boolean) => Promise<boolean>,
): Promise<void> {
	const state = await continuation.load();
	if (state.stale) {
		console.info('Navbox checkpoint is stale; skipping this continuation.');
		return;
	}
	const ids = state.pending ? state.pending.map(Number) : [...new Set(await discover())].sort((a, b) => a - b);
	if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)
		|| state.pending?.some((id, i) => id !== String(ids[i]))) {
		throw new Error('Invalid page IDs in Navbox checkpoint');
	}
	let cursor = 0;
	while (cursor < ids.length && continuation.canStart()) {
		const batch = ids.slice(cursor, cursor + 50);
		if (!await apply(batch, continuation.canStart) || process.exitCode) {
			break;
		}
		cursor += batch.length;
	}
	if (process.exitCode) {
		return;
	}
	if (cursor === ids.length && state.pending) {
		await continuation.save([]);
	} else if (cursor > 0 && cursor < ids.length) {
		await continuation.save(ids.slice(cursor).map(String));
		await continuation.signalResume();
		console.info(`Saved ${ids.length - cursor} pending Navbox page IDs.`);
	}
}
