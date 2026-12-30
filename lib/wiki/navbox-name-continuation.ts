import { Buffer } from 'node:buffer';
import { appendFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { markTaskIncomplete } from '#lib/runtime/wikiWriteSummary.ts';

const MAX_OUTPUT_BYTES = 64 * 1024;
const BUDGET_MS = 320 * 60 * 1000;

interface NavboxNameContinuation {
	pending?: number[];
	canStart: () => boolean;
	emit?: (pending: string) => Promise<void>;
}

function isValidPageId(id: unknown): id is number {
	return typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}

export function parseNavboxNamePending(raw: string): number[] {
	if (Buffer.byteLength(raw, 'utf8') > MAX_OUTPUT_BYTES) {
		throw new Error('Navbox continuation output is too large');
	}
	const pending: unknown = JSON.parse(raw);
	if (!Array.isArray(pending) || !pending.length || pending.some((id, i) => !isValidPageId(id) || i > 0 && id <= pending[i - 1])) {
		throw new Error('Invalid page IDs in Navbox continuation output');
	}
	return pending;
}

export function getNavboxNameContinuation(): NavboxNameContinuation | undefined {
	const mode = process.env.NAVBOX_NAME_MODE;
	if (!mode) {
		return;
	}
	const deadline = mode === 'resume' ? Infinity : performance.now() + BUDGET_MS;
	const canStart = () => performance.now() < deadline;
	if (mode === 'resume') {
		const pending = parseNavboxNamePending(process.env.NAVBOX_NAME_PENDING ?? '');
		return { pending, canStart };
	}
	const output = process.env.GITHUB_OUTPUT;
	if (mode !== 'initial' || !output) {
		throw new Error('Missing Navbox continuation environment');
	}
	return { canStart, emit: (pending) => appendFile(output, `navbox_name_pending=${pending}\n`) };
}

export async function processNavboxNameBatches(
	continuation: NavboxNameContinuation,
	discover: () => Promise<number[]>,
	apply: (pageIds: number[]) => Promise<void>,
): Promise<void> {
	if (!continuation.pending && !continuation.canStart()) {
		markTaskIncomplete('Navbox 名称修复', '运行时限已到，尚未查询候选页面。');
		return;
	}
	const ids = continuation.pending ?? [...new Set(await discover())].sort((a, b) => a - b);
	if (ids.some((id) => !isValidPageId(id))) {
		throw new Error('Invalid Navbox candidate IDs');
	}
	let cursor = 0;
	while (cursor < ids.length && continuation.canStart()) {
		const batch = ids.slice(cursor, cursor + 50);
		// Finish a started batch so the output contains only untouched IDs.
		await apply(batch);
		cursor += batch.length;
	}
	if (cursor === ids.length || process.exitCode) {
		return;
	}
	if (!continuation.emit || continuation.pending) {
		markTaskIncomplete('Navbox 名称修复', `尚有 ${ids.length - cursor} 个页面未处理，无法接力。`);
		return;
	}
	const pending = JSON.stringify(ids.slice(cursor));
	if (Buffer.byteLength(pending, 'utf8') > MAX_OUTPUT_BYTES) {
		markTaskIncomplete('Navbox 名称修复', `尚有 ${ids.length - cursor} 个页面未处理，接力清单超过输出大小限制。`);
		return;
	}
	await continuation.emit(pending);
	console.info(`Passed ${ids.length - cursor} pending Navbox page IDs to the follow-up job.`);
}
