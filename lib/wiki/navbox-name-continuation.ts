import { Buffer } from 'node:buffer';
import { appendFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import process from 'node:process';

const MAX_OUTPUT_BYTES = 64 * 1024;
const BUDGET_MS = 320 * 60 * 1000;

interface NavboxNameContinuation {
	pending?: number[];
	canStart: () => boolean;
	emit?: (pending: string) => Promise<void>;
}

export function parseNavboxNamePending(raw: string): number[] {
	if (Buffer.byteLength(raw, 'utf8') > MAX_OUTPUT_BYTES) {
		throw new Error('Navbox continuation output is too large');
	}
	const pending: unknown = JSON.parse(raw);
	if (!Array.isArray(pending) || !pending.length || pending.some((id, i) => typeof id !== 'number'
		|| !Number.isSafeInteger(id) || id <= 0 || i > 0 && id <= pending[i - 1])) {
		throw new Error('Invalid page IDs in Navbox continuation output');
	}
	return pending;
}

export function getNavboxNameContinuation(): NavboxNameContinuation | undefined {
	const mode = process.env.NAVBOX_NAME_MODE;
	if (!mode) {
		return;
	}
	const deadline = performance.now() + BUDGET_MS;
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
	apply: (pageIds: number[], canStart: () => boolean) => Promise<boolean>,
): Promise<void> {
	const ids = continuation.pending ?? (continuation.canStart() ? [...new Set(await discover())].sort((a, b) => a - b) : []);
	if (ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
		throw new Error('Invalid Navbox candidate IDs');
	}
	let cursor = 0;
	while (cursor < ids.length && continuation.canStart()) {
		const batch = ids.slice(cursor, cursor + 50);
		// Finish a started batch so the output contains only untouched IDs.
		if (!await apply(batch, () => true) || process.exitCode) {
			return;
		}
		cursor += batch.length;
	}
	if (cursor < ids.length && continuation.emit && !continuation.pending && !process.exitCode) {
		const pending = JSON.stringify(ids.slice(cursor));
		if (Buffer.byteLength(pending, 'utf8') > MAX_OUTPUT_BYTES) {
			console.warn('Pending Navbox page IDs do not fit in the job output; no continuation will run.');
			return;
		}
		await continuation.emit(pending);
		console.info(`Passed ${ids.length - cursor} pending Navbox page IDs to the follow-up job.`);
	}
}
