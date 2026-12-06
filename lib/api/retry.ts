import process from 'node:process';
import { MediaWikiApiError, WikiSaikouError, type MediaWikiApi, type MwApiParams, type MwTokenName } from 'wiki-saikou';
import { QUERY_VALIDATION_KEY, readRetryDelay } from './mediaWikiApi.ts';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Retry an operation that has no retry loop of its own.
 */
async function withRetry<T>(
	fn: () => Promise<T>,
	attempts: number,
	label: string,
	shouldRetry: (err: unknown) => boolean,
): Promise<T> {
	if (!Number.isSafeInteger(attempts) || attempts < 1) {
		throw new RangeError('attempts must be a positive integer');
	}
	for (let attempt = 1; ; attempt++) {
		try {
			return await fn();
		} catch (err) {
			if (attempt >= attempts || !shouldRetry(err)) {
				throw err;
			}
			const error = err instanceof Error ? err : new Error(String(err));
			const delay = readRetryDelay(error, attempt - 1);
			if (attempt === 1 || attempt % 5 === 0) {
				console.warn(`${label} failed (attempt ${attempt}/${attempts}), retrying in ${delay}ms: ${error.message}`);
			}
			await sleep(delay);
		}
	}
}

/** Validate the query response inside BotMediaWikiApi's single retry loop. */
function queryWithRetry<T>(
	api: MediaWikiApi,
	params: MwApiParams,
	{ label, requireQuery = true }: { label: string; requireQuery?: boolean },
) {
	if (params.action !== undefined && params.action !== 'query') {
		throw new TypeError('queryWithRetry only accepts MediaWiki queries');
	}
	return api.post<T>(params, {
		...requireQuery && { customEnv: { [QUERY_VALIDATION_KEY]: label || 'MediaWiki query' } },
	});
}

function assertEditSuccess(data: unknown): void {
	const errors = WikiSaikouError.extractMediaWikiApiErrors(data);
	if (errors.length) {
		throw new MediaWikiApiError(errors);
	}
	const result = (data as { edit?: { result?: string } } | undefined)?.edit?.result;
	if (result !== 'Success') {
		throw new Error(`Edit returned ${result ?? 'no result'}`);
	}
}

function isEditConflict(error: unknown): boolean {
	return error instanceof MediaWikiApiError && error.errors.length > 0
		&& error.errors.every(({ code }) => code === 'editconflict');
}

function assertRevisionDeleteSuccess(
	data: { revisiondelete?: { status?: string; items?: Array<{ status?: string }> } },
	expectedItems: number,
): void {
	const result = data?.revisiondelete;
	const successful = result?.items?.filter(({ status }) => status === 'Success').length ?? 0;
	if (result?.status !== 'Success' || result.items?.length !== expectedItems || successful !== expectedItems) {
		throw new Error(`revisiondelete confirmed ${successful}/${expectedItems} item(s)`);
	}
}

interface MediaWikiQueryData {
	continue?: MwApiParams;
	parse?: { text?: string };
	query?: {
		pages?: unknown;
		backlinks?: Array<{ title?: string }>;
		embeddedin?: Array<{ title?: string }>;
		allpages?: Array<{ title?: string; ns?: number }>;
		categorymembers?: Array<{ title?: string; ns?: number; pageid?: number }>;
		allredirects?: Array<{ fromid?: number; title?: string }>;
		logevents?: Array<{ logid?: number; title?: string; comment?: string; suppressed?: boolean; pageid?: number }>;
		usercontribs?: Array<{ user: string; title: string; timestamp: string; ns?: number }>;
		abuselog?: Array<{ id: number; hidden?: boolean }>;
		recentchanges?: Array<{ title?: string }>;
	};
}

type PostWithTokenOptions = Parameters<MediaWikiApi['postWithToken']>[2];
const PAGE_PROTECTION_CODES = new Set(['protectedpage', 'cascadeprotected', 'protectednamespace', 'titleprotected']);

function isPageProtectionError(error: unknown): boolean {
	return MediaWikiApiError.is(error) && error.errors.length > 0
		&& error.errors.every(({ code }) => PAGE_PROTECTION_CODES.has(code));
}

function warnPageProtection(error: unknown, label: string): boolean {
	if (!MediaWikiApiError.is(error) || !isPageProtectionError(error)) {
		return false;
	}
	const codes = [...new Set(error.errors.map(({ code }) => code))].join(', ');
	console.warn(`${label} 跳过: 页面受保护（${codes}）: ${error.message}`);
	return true;
}

/**
 * Execute a token-authenticated MediaWiki write action without aborting sibling tasks.
 * Logs the response JSON and checks `edit.result` when applicable.
 * Page protection errors and opted-in edit conflicts are logged as warnings
 * without changing the exit code. Other failures set `process.exitCode = 1` so remaining items still run before exiting.
 */
async function safePostWithToken<T = unknown>(
	api: MediaWikiApi,
	tokenType: MwTokenName,
	params: MwApiParams,
	{
		skipEditConflict = false, ...options
	}: NonNullable<PostWithTokenOptions> & { skipEditConflict?: boolean } = {},
) {
	const target = params.title ?? (params.pageid !== undefined ? `pageid=${String(params.pageid)}` : params.user ?? '');
	const label = `${String(params.action || tokenType)}${target ? `(${String(target)})` : ''}`;
	try {
		const res = await api.postWithToken<T>(tokenType, params, options);
		const { data } = res;
		if (params.action === 'edit') {
			assertEditSuccess(data);
		} else {
			const errors = WikiSaikouError.extractMediaWikiApiErrors(data);
			if (errors.length) {
				throw new MediaWikiApiError(errors);
			}
		}
		console.log(JSON.stringify(data));
		return res;
	} catch (error) {
		if (skipEditConflict && params.action === 'edit' && isEditConflict(error)) {
			console.warn(`${label} 跳过: 编辑冲突`);
			return undefined;
		}
		if (warnPageProtection(error, label)) {
			return undefined;
		}
		const msg = error instanceof Error ? error.message : String(error);
		console.error(`${label} 执行失败:`, msg);
		process.exitCode = 1;
		return undefined;
	}
}

export type { MediaWikiQueryData };
export {
	withRetry,
	queryWithRetry,
	assertEditSuccess,
	isEditConflict,
	isPageProtectionError,
	warnPageProtection,
	assertRevisionDeleteSuccess,
	safePostWithToken,
};
