import { Buffer } from 'node:buffer';
import process from 'node:process';
import { isRetryableTransportError, parseRetryAfterMs } from 'wiki-saikou';
import config from '#lib/config/index.ts';
import { MAX_RETRY_AFTER_MS } from './mediaWikiApi.ts';
import { withRetry } from './retry.ts';

const [envOwner, envRepo] = (process.env.GITHUB_REPOSITORY ?? '').split('/');
const DEFAULT_OWNER = envOwner || 'lovelyCARDINAL';
const DEFAULT_REPO = envRepo || 'WikiBots';

interface RepoOptions {
	owner?: string;
	repo?: string;
	branch?: string;
}

export interface RepoFile {
	content: string;
	sha: string;
}

const contentsUrl = (path: string, owner = DEFAULT_OWNER, repo = DEFAULT_REPO): string => {
	const encodedPath = path.replace(/^\/+|\/+$/g, '').split('/').map(encodeURIComponent).join('/');
	return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`;
};

const GITHUB_READ_ATTEMPTS = 4;

class GitHubContentsError extends Error {
	readonly status?: number;
	readonly retryable: boolean;
	readonly headers?: Record<string, string>;

	constructor(message: string, status?: number, retryable = false, headers?: Record<string, string>) {
		super(message);
		this.status = status;
		this.retryable = retryable;
		this.headers = headers;
	}
}

export const getHttpStatus = (error: unknown): number | undefined => error instanceof GitHubContentsError ? error.status : undefined;

const shouldRetryContentsRead = (error: unknown): boolean => error instanceof GitHubContentsError && error.retryable
	&& (parseRetryAfterMs(error, Number.MAX_SAFE_INTEGER) ?? 0) <= MAX_RETRY_AFTER_MS;

function contentsHttpError(label: string, { status, headers }: Response): GitHubContentsError {
	const retryAfter = headers.get('retry-after');
	const retryHeaders = retryAfter ? { 'retry-after': retryAfter } : undefined;
	const primaryLimited = (status === 403 || status === 429) && headers.get('x-ratelimit-remaining') === '0';
	if (primaryLimited) {
		const reset = headers.get('x-ratelimit-reset');
		const resetMs = reset && /^\d+$/.test(reset) ? Number(reset) * 1000 : NaN;
		const resetDelay = Number.isSafeInteger(resetMs) ? Math.max(0, resetMs - Date.now()) : undefined;
		const retryDelay = parseRetryAfterMs({ headers: retryHeaders }, Number.MAX_SAFE_INTEGER);
		const wait = Math.max(resetDelay ?? -1, retryDelay ?? -1);
		// Convert the reset into the same delay format used by the backoff and budget checks.
		const delayHeaders = wait >= 0 ? { 'retry-after': String(wait / 1000) } : undefined;
		return new GitHubContentsError(`${label} returned HTTP ${status}`, status, wait >= 0, delayHeaders);
	}
	const retryable = [408, 429, 500, 502, 503, 504].includes(status)
		|| status === 403 && parseRetryAfterMs({ headers: retryHeaders }) !== undefined;
	return new GitHubContentsError(`${label} returned HTTP ${status}`, status, retryable, retryHeaders);
}

async function requestContents(method: 'GET' | 'PUT', path: string, options: RepoOptions, body?: string, blobSha?: string): Promise<Response> {
	const label = `GitHub ${method} ${path}`;
	let response: Response;
	try {
		const url = blobSha
			? `https://api.github.com/repos/${encodeURIComponent(options.owner ?? DEFAULT_OWNER)}/${encodeURIComponent(options.repo ?? DEFAULT_REPO)}/git/blobs/${encodeURIComponent(blobSha)}`
			: contentsUrl(path, options.owner, options.repo) + (method === 'GET' && options.branch ? `?ref=${encodeURIComponent(options.branch)}` : '');
		response = await fetch(url, {
			method,
			body,
			signal: AbortSignal.timeout(15_000),
			headers: {
				Accept: blobSha ? 'application/vnd.github.raw+json' : method === 'GET' ? 'application/vnd.github.object+json' : 'application/vnd.github+json',
				'User-Agent': 'lovelyCARDINAL/WikiBots',
				'X-GitHub-Api-Version': '2022-11-28',
				...config.ghaccess && { Authorization: `Bearer ${config.ghaccess}` },
				...body !== undefined && { 'Content-Type': 'application/json' },
			},
		});
	} catch (error) {
		const reason = error instanceof Error && error.name === 'TimeoutError' ? 'timed out' : 'failed before receiving a response';
		// A transport error can include the authenticated request in logs.
		throw new GitHubContentsError(`${label} ${reason}`, undefined, reason === 'timed out' || isRetryableTransportError(error));
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		throw contentsHttpError(label, response);
	}
	return response;
}

async function getRepoFileMetadata(path: string, options: RepoOptions) {
	const file = await withRetry(async () => {
		const response = await requestContents('GET', path, options);
		try {
			return await response.json() as { type?: unknown; content?: unknown; sha?: unknown; encoding?: unknown } | null;
		} catch (error) {
			const retryable = error instanceof SyntaxError || error instanceof Error && error.name === 'TimeoutError'
				|| isRetryableTransportError(error);
			// Do not expose the authenticated request via the cause.
			throw new GitHubContentsError(`GitHub GET ${path} returned unreadable JSON`, response.status, retryable);
		}
	}, GITHUB_READ_ATTEMPTS, `GitHub GET ${path}`, shouldRetryContentsRead);
	if (
		!file
		|| typeof file !== 'object'
		|| Array.isArray(file)
		|| file.type !== 'file'
		|| typeof file.sha !== 'string'
		|| !file.sha
	) {
		throw new Error(`Unexpected GitHub response for ${path}`);
	}
	return { sha: file.sha, content: file.content, encoding: file.encoding };
}

export async function getRepoFileSha(path: string, options: RepoOptions = {}): Promise<string> {
	return (await getRepoFileMetadata(path, options)).sha;
}

export async function getRepoFile(path: string, options: RepoOptions = {}): Promise<RepoFile> {
	const file = await getRepoFileMetadata(path, options);
	if (file.encoding === 'none' && /^[0-9a-f]{40}$/u.test(file.sha)) {
		// The Contents API omits inline content for large files. Read the exact
		// blob, not a second copy of the path that may have changed meanwhile.
		const content = await withRetry(async () => {
			const response = await requestContents('GET', path, options, undefined, file.sha);
			try {
				return await response.text();
			} catch (error) {
				throw new GitHubContentsError(`GitHub GET ${path} returned an unreadable blob`, response.status, error instanceof Error && error.name === 'TimeoutError' || isRetryableTransportError(error));
			}
		}, GITHUB_READ_ATTEMPTS, `GitHub GET blob for ${path}`, shouldRetryContentsRead);
		return { content, sha: file.sha };
	}
	if (typeof file.content !== 'string' || file.encoding !== 'base64') {
		throw new Error(`Expected base64 content for ${path}`);
	}
	return {
		content: Buffer.from(file.content, 'base64').toString('utf8'),
		sha: file.sha,
	};
}

export async function putRepoFile(
	path: string,
	options: RepoOptions & {
		content: string;
		message: string;
		sha?: string;
	},
): Promise<void> {
	// A lost write response does not establish that the commit failed. Never replay here.
	const response = await requestContents('PUT', path, options, JSON.stringify({
		message: options.message,
		content: Buffer.from(options.content, 'utf8').toString('base64'),
		...options.sha && { sha: options.sha },
		...options.branch && { branch: options.branch },
	}));
	await response.body?.cancel().catch(() => undefined);
}
