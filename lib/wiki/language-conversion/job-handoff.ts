import { Buffer } from 'node:buffer';
import { appendFile, open, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import process from 'node:process';

const BUDGET_MS = 320 * 60 * 1000;
// Bound JSON parsing while allowing a full 100,000-page scan, even with long titles.
const MAX_BYTES = 64 * 1024 * 1024;
// MediaWiki's 255-byte title limit excludes the namespace prefix.
const MAX_FULL_TITLE_BYTES = 512;

function isValidTitle(title: unknown): title is string {
	return typeof title === 'string' && title.trim() === title && title.length > 0
		&& Buffer.byteLength(title) <= MAX_FULL_TITLE_BYTES && !/[\p{Cc}<>[\]{}|#]/u.test(title);
}

function validateTitles(titles: unknown): asserts titles is string[] {
	if (!Array.isArray(titles) || !titles.length || new Set(titles).size !== titles.length || !titles.every(isValidTitle)) {
		throw new Error('Invalid NoteTA handoff titles');
	}
}

async function readPending(path: string): Promise<string[]> {
	const file = await open(path, 'r');
	try {
		const info = await file.stat();
		if (!info.isFile() || !info.size || info.size > MAX_BYTES) {
			throw new Error('Invalid NoteTA handoff file size or type');
		}
		const json = await file.readFile();
		if (json.length > MAX_BYTES) {
			throw new Error('NoteTA handoff file exceeds the size limit');
		}
		const titles: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(json));
		validateTitles(titles);
		return titles;
	} finally {
		await file.close();
	}
}

type SendPending = (titles: string[]) => Promise<void>;

export type NoteTAJobHandoff =
	| { mode: 'report'; send: SendPending }
	| { mode: 'repair'; pending: string[]; canStart: () => boolean; send: SendPending }
	| { mode: 'resume'; pending: string[]; canStart: () => boolean };

export async function getNoteTAJobHandoff(): Promise<NoteTAJobHandoff | undefined> {
	const mode = process.env.LANGUAGE_CONVERSION_MODE;
	if (!mode) {
		return;
	}
	if (mode !== 'report' && mode !== 'repair' && mode !== 'resume') {
		throw new Error('Invalid NoteTA job handoff mode');
	}

	const deadline = mode === 'repair' ? performance.now() + BUDGET_MS : Infinity;
	const canStart = (): boolean => performance.now() < deadline;
	const input = process.env.NOTE_TA_PENDING_INPUT;
	const loadPending = (): Promise<string[]> => {
		if (!input) {
			throw new Error('Missing NOTE_TA_PENDING_INPUT for NoteTA job handoff');
		}
		return readPending(input);
	};
	if (mode === 'resume') {
		return { mode, pending: await loadPending(), canStart };
	}

	const output = process.env.NOTE_TA_PENDING_OUTPUT;
	const githubOutput = process.env.GITHUB_OUTPUT;
	if (!output || !githubOutput) {
		throw new Error('Missing NOTE_TA_PENDING_OUTPUT or GITHUB_OUTPUT for NoteTA job handoff');
	}
	const send: SendPending = async (titles) => {
		validateTitles(titles);
		const json = JSON.stringify(titles);
		if (Buffer.byteLength(json) > MAX_BYTES) {
			throw new Error(`NoteTA handoff file exceeds the size limit (${titles.length} pages)`);
		}
		await writeFile(output, json);
		await appendFile(githubOutput, `pending-count=${titles.length}\n`);
	};
	return mode === 'report' ? { mode, send } : { mode, pending: await loadPending(), canStart, send };
}
