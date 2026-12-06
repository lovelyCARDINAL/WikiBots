import { Buffer } from 'node:buffer';
import { appendFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { getRepoFile, putRepoFile } from '#lib/api/githubContents.ts';

const BUDGET_MS = 320 * 60 * 1000;
const MAX_CHECKPOINT_BYTES = 512 * 1024;
const ATTEMPT = /^[1-9]\d{0,19}\.[1-9]\d{0,5}$/u;

interface NoteTACheckpoint {
	attempt: string;
	pending: string[];
}

export function parseNoteTACheckpoint(content: string): NoteTACheckpoint | null {
	if (Buffer.byteLength(content) > MAX_CHECKPOINT_BYTES) {
		throw new Error('NoteTA checkpoint exceeds the size limit');
	}
	const value: unknown = JSON.parse(content);
	if (value === null) {
		return null;
	}
	const state = value as Partial<NoteTACheckpoint>;
	if (!state || typeof state !== 'object' || typeof state.attempt !== 'string' || !ATTEMPT.test(state.attempt)
		|| !Array.isArray(state.pending)
		|| !state.pending.every((title: unknown) => typeof title === 'string' && title.trim() === title && title.length > 0
			&& Buffer.byteLength(title) <= 255 && !/[\p{Cc}<>[\]{}|#]/u.test(title))
		|| new Set(state.pending).size !== state.pending.length) {
		throw new Error('Invalid NoteTA checkpoint');
	}
	return { attempt: state.attempt, pending: state.pending };
}

export interface NoteTAContinuation {
	canStart: () => boolean;
	load: () => Promise<{ pending?: string[]; stale: boolean }>;
	save: (pending: string[]) => Promise<void>;
	signalResume: () => Promise<void>;
}

export function createNoteTAContinuation(
	{ attempt, from, now, read, write, signal }: {
		attempt: string;
		from?: string;
		now: () => number;
		read: () => Promise<{ sha: string; content: string }>;
		write: (content: string, sha: string) => Promise<void>;
		signal: (attempt: string) => Promise<void>;
	},
): NoteTAContinuation {
	if (!ATTEMPT.test(attempt) || from && (!ATTEMPT.test(from) || from === attempt)) {
		throw new Error('Invalid NoteTA continuation attempt');
	}
	const deadline = now() + BUDGET_MS;
	let sha: string | undefined;

	async function save(pending: string[]): Promise<void> {
		if (!sha) {
			throw new Error('NoteTA checkpoint was not loaded');
		}
		const content = pending.length ? `${JSON.stringify({ attempt, pending })}\n` : 'null\n';
		parseNoteTACheckpoint(content);
		await write(content, sha);
	}
	return {
		canStart: () => now() < deadline,
		load: async () => {
			const file = await read();
			({ sha } = file);
			const state = parseNoteTACheckpoint(file.content);
			if (from) {
				return state?.attempt === from && state.pending.length
					? { pending: state.pending, stale: false } : { stale: true };
			}
			if (state?.pending.length) {
				// An intervening fresh run must make older queued continuations inert.
				await save([]);
				const cleared = await read();
				if (parseNoteTACheckpoint(cleared.content) !== null) {
					throw new Error('NoteTA checkpoint changed while clearing it');
				}
				({ sha } = cleared);
			}
			return { stale: false };
		},
		save,
		signalResume: async () => {
			if (!from) {
				await signal(attempt);
			}
		},
	};
}

export function getNoteTAContinuation(site: 'moegirl' | 'qiuwen'): NoteTAContinuation | undefined {
	const attempt = process.env.LANGUAGE_CONVERSION_ATTEMPT;
	const from = process.env.LANGUAGE_CONVERSION_FROM;
	const output = process.env.GITHUB_OUTPUT;
	if (!attempt && !from) {
		return;
	}
	if (!attempt || !output) {
		throw new Error('Missing NoteTA continuation environment');
	}
	const path = `data/language-conversion/${site}.json`;
	return createNoteTAContinuation({
		attempt,
		from,
		now: () => performance.now(),
		read: () => getRepoFile(path),
		write: (content, sha) => putRepoFile(path, { content, sha, message: `chore: update ${site} NoteTA checkpoint` }),
		signal: (owner) => appendFile(output, `language_conversion_resume=${owner}\n`),
	});
}
