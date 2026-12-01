import { Buffer } from 'buffer';
import process from 'process';
import { Fexios, FexiosResponseError } from 'fexios';
import config from '#lib/config/index.ts';

const [envOwner, envRepo] = (process.env.GITHUB_REPOSITORY ?? '').split('/');
const DEFAULT_OWNER = envOwner || 'lovelyCARDINAL';
const DEFAULT_REPO = envRepo || 'WikiBots';

const github = new Fexios({
	baseURL: 'https://api.github.com',
	timeout: 15_000,
	headers: {
		Accept: 'application/vnd.github+json',
		'User-Agent': 'lovelyCARDINAL/WikiBots',
		'X-GitHub-Api-Version': '2022-11-28',
		...config.ghaccess && { Authorization: `Bearer ${config.ghaccess}` },
	},
	fetch: (input, init) => globalThis.fetch(input, init),
});

interface RepoOptions {
	owner?: string;
	repo?: string;
}

export interface RepoFile {
	content: string;
	sha: string;
}

const contentsPath = (path: string, owner = DEFAULT_OWNER, repo = DEFAULT_REPO): string => {
	const encodedPath = path.replace(/^\/+|\/+$/g, '').split('/').map(encodeURIComponent).join('/');
	return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`;
};

export const getHttpStatus = (error: unknown): number | undefined => error instanceof FexiosResponseError ? error.response?.status : undefined;

export async function getRepoFile(path: string, options?: RepoOptions): Promise<RepoFile> {
	const { data } = await github.get<unknown>(contentsPath(path, options?.owner, options?.repo));
	const file = data as { type?: unknown; content?: unknown; sha?: unknown; encoding?: unknown } | null;
	if (
		!file
		|| typeof file !== 'object'
		|| Array.isArray(file)
		|| file.type !== 'file'
		|| typeof file.content !== 'string'
		|| !file.content
		|| typeof file.sha !== 'string'
		|| !file.sha
		|| file.encoding !== 'base64'
	) {
		throw new Error(`Unexpected GitHub response for ${path}`);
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
	await github.put(contentsPath(path, options.owner, options.repo), {
		message: options.message,
		content: Buffer.from(options.content, 'utf8').toString('base64'),
		...options.sha && { sha: options.sha },
	});
}
