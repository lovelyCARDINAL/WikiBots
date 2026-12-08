import { Buffer } from 'node:buffer';
import { appendFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { gunzipSync, gzipSync } from 'node:zlib';

const BUDGET_MS = 320 * 60 * 1000;
// Keep the compressed payload below the runner's per-variable cap.
const MAX_OUTPUT_LENGTH = 120_000;
const MAX_BYTES = 4 * 1024 * 1024;
// MediaWiki's 255-byte title limit excludes the namespace prefix.
const MAX_FULL_TITLE_BYTES = 512;

function parseTitles(json: string): string[] {
	const titles: unknown = JSON.parse(json);
	if (!Array.isArray(titles) || !titles.length || new Set(titles).size !== titles.length
		|| !titles.every((title: unknown) => typeof title === 'string' && title.trim() === title && title.length > 0
			&& Buffer.byteLength(title) <= MAX_FULL_TITLE_BYTES && !/[\p{Cc}<>[\]{}|#]/u.test(title))) {
		throw new Error('Invalid NoteTA handoff titles');
	}
	return titles;
}

export function encodeNoteTAHandoff(titles: string[]): string | undefined {
	const json = JSON.stringify(titles);
	if (Buffer.byteLength(json) > MAX_BYTES) {
		return;
	}
	parseTitles(json);
	const data = gzipSync(json).toString('base64');
	return data.length <= MAX_OUTPUT_LENGTH ? data : undefined;
}

export function decodeNoteTAHandoff(data: string): string[] {
	if (!data || data.length > MAX_OUTPUT_LENGTH || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data)) {
		throw new Error('Invalid NoteTA handoff payload');
	}
	return parseTitles(gunzipSync(Buffer.from(data, 'base64'), { maxOutputLength: MAX_BYTES }).toString('utf8'));
}

type SendPending = (titles: string[]) => Promise<boolean>;

export type NoteTAJobHandoff =
	| { mode: 'report'; send: SendPending }
	| { mode: 'repair'; pending: string[]; canStart: () => boolean; send: SendPending }
	| { mode: 'resume'; pending: string[]; canStart: () => boolean };

export function getNoteTAJobHandoff(): NoteTAJobHandoff | undefined {
	const mode = process.env.LANGUAGE_CONVERSION_MODE;
	if (!mode) {
		return;
	}
	const deadline = mode === 'repair' ? performance.now() + BUDGET_MS : Infinity;
	const canStart = (): boolean => performance.now() < deadline;
	if (mode === 'resume') {
		return { mode, pending: decodeNoteTAHandoff(process.env.NOTE_TA_PENDING ?? ''), canStart };
	}
	const output = process.env.GITHUB_OUTPUT;
	if (mode !== 'report' && mode !== 'repair' || !output) {
		throw new Error('Invalid NoteTA job handoff mode or missing GITHUB_OUTPUT');
	}
	const send: SendPending = async (titles) => {
		const payload = encodeNoteTAHandoff(titles);
		if (!payload) {
			return false;
		}
		await appendFile(output, `pending=${payload}\n`);
		return true;
	};
	return mode === 'report' ? { mode, send }
		: { mode, pending: decodeNoteTAHandoff(process.env.NOTE_TA_PENDING ?? ''), canStart, send };
}
