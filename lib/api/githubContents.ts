import { Buffer } from 'node:buffer';
import process from 'node:process';
import config from '#lib/config/index.ts';

const [envOwner, envRepo] = (process.env.GITHUB_REPOSITORY ?? '').split('/');
const DEFAULT_OWNER = envOwner || 'lovelyCARDINAL';
const DEFAULT_REPO = envRepo || 'WikiBots';

interface RepoOptions {
	owner?: string;
	repo?: string;
}

export interface RepoFile {
	content: string;
	sha: string;
}

const contentsUrl = (path: string, owner = DEFAULT_OWNER, repo = DEFAULT_REPO): string => {
	const encodedPath = path.replace(/^\/+|\/+$/g, '').split('/').map(encodeURIComponent).join('/');
	return `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`;
};

class GitHubContentsError extends Error {
	readonly status: number;

	constructor(message: string, status: number) {
		super(message);
		this.status = status;
	}
}

export const getHttpStatus = (error: unknown): number | undefined => error instanceof GitHubContentsError ? error.status : undefined;

async function requestContents(method: 'GET' | 'PUT', path: string, options: RepoOptions, body?: string): Promise<Response> {
	const label = `GitHub ${method} ${path}`;
	let response: Response;
	try {
		response = await fetch(contentsUrl(path, options.owner, options.repo), {
			method,
			body,
			signal: AbortSignal.timeout(15_000),
			headers: {
				Accept: method === 'GET' ? 'application/vnd.github.object+json' : 'application/vnd.github+json',
				'User-Agent': 'lovelyCARDINAL/WikiBots',
				'X-GitHub-Api-Version': '2022-11-28',
				...config.ghaccess && { Authorization: `Bearer ${config.ghaccess}` },
				...body !== undefined && { 'Content-Type': 'application/json' },
			},
		});
	} catch (error) {
		const reason = error instanceof Error && error.name === 'TimeoutError' ? 'timed out' : 'failed before receiving a response';
		// eslint-disable-next-line preserve-caught-error -- A transport error can include the authenticated request in logs.
		throw new Error(`${label} ${reason}`);
	}
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		throw new GitHubContentsError(`${label} returned HTTP ${response.status}`, response.status);
	}
	return response;
}

async function getRepoFileMetadata(path: string, options: RepoOptions) {
	const response = await requestContents('GET', path, options);
	const file = await response.json() as { type?: unknown; content?: unknown; sha?: unknown; encoding?: unknown } | null;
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
	const response = await requestContents('PUT', path, options, JSON.stringify({
		message: options.message,
		content: Buffer.from(options.content, 'utf8').toString('base64'),
		...options.sha && { sha: options.sha },
	}));
	await response.body?.cancel().catch(() => undefined);
}
