import { AsyncLocalStorage } from 'node:async_hooks';
import {
	FexiosError,
	FexiosErrorCodes,
	MediaWikiApi,
	MediaWikiApiError,
	WikiSaikouError,
	createRetryDelay,
	isRetryableTransportError,
	parseRetryAfterMs,
	type MediaWikiNodeInitConfig,
	type MwApiParams,
	type MwTokenName,
	type WikiSaikouRequestOptions,
} from 'wiki-saikou';
import { getWikiSiteLabel } from '#lib/config/index.ts';
import logger from '#lib/runtime/logger.ts';
import { hasPrivateWikiLogs, privateWikiError, wikiLogError } from '#lib/runtime/wikiLogPolicy.ts';
import { markRestrictedPageRead } from './pageReadProtection.ts';
import { exposeMainRevisionContent, requestMainRevisionSlot } from './revisionSlots.ts';

const READ_ACTIONS = new Set<unknown>(['query', 'parse']);
const PRE_EXECUTION_ERRORS = new Set(['maxlag', 'ratelimited']);
const RETRYABLE_API_ERRORS = new Set([...PRE_EXECUTION_ERRORS, 'internal_api_error']);
export const READ_MAX_ATTEMPTS = 10;
export const WRITE_MAX_ATTEMPTS = 20;
const LOGIN_5XX_MAX_RETRIES = 2;
const RETRYABLE_SEARCH_CODES = new Set([
	'cirrussearch-backend-error',
	'cirrussearch-too-busy-error',
	'cirrussearch-regex-too-busy-error',
	'cirrussearch-timed-out',
	'cirrussearch-regex-timed-out',
]);
export const SEARCH_VALIDATION_KEY = 'wikiBotsRequireCompleteSearch';
export const QUERY_VALIDATION_KEY = 'wikiBotsRequireQuery';
const GLOBAL_READ_DENIAL_CODES = new Set(['readapidenied', 'action-notallowed', 'notloggedin', 'assertuserfailed', 'assertbotfailed']);
const PARSE_DENIAL_CODES = new Set(['action-notallowed', 'unknownaction', 'permissiondenied', 'accessdenied']);

export const MAX_RETRY_AFTER_MS = 300_000;
export const readRetryDelay = createRetryDelay({ baseDelayMs: 1_000, maxDelayMs: 15_000, maxRetryAfterMs: MAX_RETRY_AFTER_MS, jitter: true });

type ErrorResponse = Pick<Response, 'status' | 'headers'>;
type ErrorResponses = { response?: ErrorResponse; rawResponse?: ErrorResponse };

function getHttpStatus(error: Error): number | undefined {
	const err = error as Error & ErrorResponses & { context?: ErrorResponses };
	return err.response?.status ?? err.rawResponse?.status ?? err.context?.response?.status ?? err.context?.rawResponse?.status;
}

function getLoginErrorResponse(error: Error): ErrorResponse | undefined {
	const err = error as Error & ErrorResponses & { context?: ErrorResponses; cause?: ErrorResponses };
	return err.response ?? err.rawResponse ?? err.context?.response ?? err.context?.rawResponse
		?? err.cause?.response ?? err.cause?.rawResponse;
}

/** Log only response metadata, not a raw login response or request context. */
export function describeLoginFailure(error: unknown): string {
	if (!(error instanceof Error)) {
		return 'Unknown login error';
	}
	const response = getLoginErrorResponse(error);
	const status = response?.status;
	const headers = response?.headers;
	const mediaType = headers?.get?.('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
	const reason = FexiosError.is(error, FexiosErrorCodes.BODY_TRANSFORM_ERROR)
		? 'Invalid JSON response'
		: 'Login request failed';
	const code = FexiosError.is(error) || WikiSaikouError.is(error) ? error.code : undefined;
	return [
		reason,
		status === undefined ? undefined : `HTTP ${status}`,
		mediaType && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mediaType) ? mediaType : undefined,
		code,
	].filter(Boolean).join('; ');
}

export function isGlobalReadDenied(error: unknown): boolean {
	if (MediaWikiApiError.is(error)) {
		return error.errors.some(({ code }) => GLOBAL_READ_DENIAL_CODES.has(code));
	}
	const status = error instanceof Error ? getHttpStatus(error) : undefined;
	return status === 401 || status === 403;
}

export function isParseUnavailable(error: unknown): boolean {
	return MediaWikiApiError.is(error) && error.errors.length > 0
		&& error.errors.every(({ code }) => PARSE_DENIAL_CODES.has(code));
}

const MAX_TIMER_DELAY_MS = 2_147_483_647;

export class RateLimitBudgetExceededError extends Error {
	readonly retryAfterMs: number;
	readonly maxRetryAfterMs: number;

	constructor(retryAfterMs: number, maxRetryAfterMs: number) {
		super(`Site rate limited: Retry-After ${retryAfterMs}ms exceeds ${maxRetryAfterMs}ms wait budget`);
		this.name = 'RateLimitBudgetExceededError';
		this.retryAfterMs = retryAfterMs;
		this.maxRetryAfterMs = maxRetryAfterMs;
	}
}

export function isFatalWikiAccessError(error: unknown): boolean {
	return isGlobalReadDenied(error) || error instanceof RateLimitBudgetExceededError;
}

function exceedsRetryAfterBudget(error: Error): boolean {
	return (parseRetryAfterMs(error, Number.MAX_SAFE_INTEGER) ?? 0) > MAX_RETRY_AFTER_MS;
}

export function isRetryableReadError(error: unknown): boolean {
	if (!(error instanceof Error) || error instanceof RateLimitBudgetExceededError || exceedsRetryAfterBudget(error)) {
		return false;
	}
	if (isRetryableTransportError(error)) {
		return true;
	}
	const status = getHttpStatus(error);
	if (status !== undefined && status >= 200 && status < 300
		&& FexiosError.is(error, FexiosErrorCodes.BODY_TRANSFORM_ERROR)) {
		return true;
	}
	return MediaWikiApiError.is(error)
		&& (error.cause?.response?.status ?? error.cause?.rawResponse?.status ?? 200) < 400
		&& error.errors.length > 0
		&& error.errors.every(({ code }) => RETRYABLE_API_ERRORS.has(code));
}

export function isRetryableSearchError(error: unknown): boolean {
	if (isRetryableReadError(error)) {
		return true;
	}
	return MediaWikiApiError.is(error) && !exceedsRetryAfterBudget(error)
		&& (getHttpStatus(error) ?? error.cause?.response?.status ?? error.cause?.rawResponse?.status ?? 200) < 400
		&& error.errors.length > 0
		&& error.errors.every(({ code }) => RETRYABLE_API_ERRORS.has(code) || RETRYABLE_SEARCH_CODES.has(code));
}

/**
 * Only replay Action API writes when the server explicitly rejected execution.
 * A bare HTTP 429, a gateway error, an unreadable response, or a mixed error
 * payload does not prove the write was rejected.
 */
function isRetryableWriteError(error: unknown): boolean {
	if (!MediaWikiApiError.is(error) || exceedsRetryAfterBudget(error)) {
		return false;
	}
	const status = error.cause?.response?.status ?? error.cause?.rawResponse?.status;
	return status !== undefined && (status >= 200 && status < 300 || status === 429)
		&& error.errors.length > 0
		&& error.errors.every(({ code }) => PRE_EXECUTION_ERRORS.has(code));
}

function isConfirmedBadToken(error: unknown): boolean {
	if (!MediaWikiApiError.is(error) || exceedsRetryAfterBudget(error)) {
		return false;
	}
	const status = error.cause?.response?.status ?? error.cause?.rawResponse?.status;
	return status !== undefined && status >= 200 && status < 300
		&& error.errors.length > 0
		&& error.errors.every(({ code }) => code === 'badtoken');
}

// Prevent the SDK's built-in badtoken handling from replaying an ambiguous
// error. Keep the original outside its reach, then rethrow it for the caller.
class AmbiguousTokenError extends Error {
	readonly original: unknown;

	constructor(original: unknown) {
		super('Token rejection did not establish that the request was safe to replay');
		this.original = original;
	}
}

class RequestAttemptLimitError extends Error {
	constructor(limit: number) {
		super(`MediaWiki request reached its limit of ${limit} attempts`);
	}
}

function getAttemptLimit(requested: number | undefined, maxAttempts: number): number {
	if (requested === undefined) {
		return maxAttempts;
	}
	return Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, maxAttempts) : 1;
}

type PostWithTokenOptions = Parameters<MediaWikiApi['postWithToken']>[2];
type AttemptBudget = { limit: number; sent: number; tokenWrite: boolean };

function getAction(params?: WikiSaikouRequestOptions['query'] | MwApiParams | FormData): unknown {
	if (params instanceof URLSearchParams || params instanceof FormData) {
		const actions = params.getAll('action');
		return actions.length <= 1 ? actions[0] : actions;
	}
	return params?.action;
}

type ActionParams = MwApiParams | URLSearchParams | FormData;
type RequestQuery = WikiSaikouRequestOptions['query'];

function actionField(params: RequestQuery | ActionParams | undefined, key: string): unknown {
	if (params instanceof URLSearchParams || params instanceof FormData) {
		const values = params.getAll(key);
		return values.length <= 1 ? values[0] : values;
	}
	return (params as Record<string, unknown> | undefined)?.[key];
}

/** Actions allowed to replay after a transient failure with an uncertain outcome. */
function canReplayWrite(params: ActionParams, query?: RequestQuery): boolean {
	// Do not guess how MediaWiki resolves competing body and URL parameters.
	if (query !== undefined) {
		return false;
	}
	const read = (key: string) => actionField(params, key);
	if (['action', 'section', 'text'].some((key) => Array.isArray(read(key)))) {
		return false;
	}
	const action = read('action');
	if (action === 'delete' || action === 'purge' || action === 'watch' && read('expiry') === undefined) {
		return true;
	}
	if (action !== 'edit') {
		return false;
	}
	const append = read('appendtext');
	const prepend = read('prependtext');
	const section = read('section');
	const sectionNeedsBase = section !== undefined && section !== '0' && section !== 0;
	const replayableSection = section !== 'new' && (!sectionNeedsBase || read('baserevid') !== undefined);
	if (!replayableSection || ['undo', 'redirect', 'recreate'].some((key) => read(key) !== undefined)
		|| [append, prepend].some((value) => value !== undefined && value !== '')) {
		return false;
	}
	// Keep any revision check the caller supplied, but do not require one
	// for a replacement to qualify for a transport retry.
	const text = read('text');
	return typeof text === 'string' || text === undefined && (append === '' || prepend === '');
}

function isTokenQuery(query: MwApiParams): boolean {
	const action = getAction(query) ?? 'query';
	const meta = actionField(query, 'meta');
	return action === 'query' && (meta === 'tokens' || Array.isArray(meta) && meta.includes('tokens'));
}

export function isRetryableWriteTransportError(error: unknown): boolean {
	return error instanceof Error && !(error instanceof RateLimitBudgetExceededError)
		&& !exceedsRetryAfterBudget(error) && isRetryableTransportError(error);
}

function writeRetryPredicate(params: ActionParams, query?: RequestQuery) {
	const replay = canReplayWrite(params, query);
	return (error: Error) => isRetryableWriteError(error) || replay && isRetryableWriteTransportError(error);
}

export type BotMediaWikiConfig = MediaWikiNodeInitConfig & {
	maxAttempts?: number;
	minRequestIntervalMs?: number;
	skipRestrictedPageReads?: boolean;
	requestPacer?: RequestPacer;
};

export interface RequestPacer {
	waitForSlot(): Promise<void>;
	defer(delayMs: number): Error | undefined;
}

export function createRequestPacer(minIntervalMs: number, maxRetryAfterMs = MAX_RETRY_AFTER_MS): RequestPacer {
	let nextAvailableAt = 0;
	let queue = Promise.resolve();
	let budgetError: Error | undefined;
	let cancelWait: (() => void) | undefined;

	const sleepUntilChanged = (ms: number): Promise<void> => new Promise((resolve) => {
		const timer = setTimeout(() => {
			cancelWait = undefined;
			resolve();
		}, ms);
		cancelWait = () => {
			clearTimeout(timer);
			cancelWait = undefined;
			resolve();
		};
	});

	return {
		waitForSlot() {
			if (budgetError) {
				return Promise.reject(budgetError);
			}
			const slot = queue.then(async () => {
				while (true) {
					if (budgetError) {
						throw budgetError;
					}
					const now = performance.now();
					const remainingMs = nextAvailableAt - now;
					if (remainingMs <= 0) {
						nextAvailableAt = now + minIntervalMs;
						break;
					}
					await sleepUntilChanged(Math.min(Math.ceil(remainingMs), MAX_TIMER_DELAY_MS));
				}
			});
			queue = slot.catch(() => undefined);
			return slot;
		},
		defer(delayMs) {
			if (!Number.isFinite(delayMs) || delayMs <= 0) {
				return budgetError;
			}
			if (delayMs > maxRetryAfterMs) {
				budgetError ??= new RateLimitBudgetExceededError(delayMs, maxRetryAfterMs);
				cancelWait?.();
				return budgetError;
			}
			nextAvailableAt = Math.max(nextAvailableAt, performance.now() + delayMs);
			return budgetError;
		},
	};
}

export class BotMediaWikiApi extends MediaWikiApi {
	readonly skipRestrictedPageReads: boolean;
	private readonly maxReadAttempts: number;
	private readonly maxWriteAttempts: number;
	private readonly attemptBudget = new AsyncLocalStorage<AttemptBudget>();

	constructor({ minRequestIntervalMs = 0, requestPacer, skipRestrictedPageReads = false, maxAttempts, ...config }: BotMediaWikiConfig) {
		super({ throwOnApiError: true, ...config });
		this.skipRestrictedPageReads = skipRestrictedPageReads;
		this.maxReadAttempts = getAttemptLimit(maxAttempts, READ_MAX_ATTEMPTS);
		this.maxWriteAttempts = getAttemptLimit(maxAttempts, WRITE_MAX_ATTEMPTS);
		const pacer = requestPacer ?? (minRequestIntervalMs > 0 ? createRequestPacer(minRequestIntervalMs) : undefined);
		this.installBudgetHook(pacer);
		if (pacer) {
			this.installPacingHook(pacer);
		}
		this.installAssertionHook();
		this.installValidationHook();
	}

	private installBudgetHook(pacer?: RequestPacer): void {
		this.request.on('beforeActualFetch', async (ctx) => {
			const budget = this.attemptBudget.getStore();
			if (budget && budget.sent >= budget.limit) {
				throw new RequestAttemptLimitError(budget.limit);
			}
			await pacer?.waitForSlot();
			if (budget) {
				budget.sent++;
			}
			return ctx;
		});
	}

	private installPacingHook(pacer: RequestPacer): void {
		this.request.on('afterRawResponse', (ctx) => {
			if (ctx.rawResponse.status === 429) {
				const delayMs = parseRetryAfterMs(ctx, Number.MAX_SAFE_INTEGER);
				if (delayMs !== undefined) {
					const error = pacer.defer(delayMs);
					if (error) {
						void ctx.rawResponse.body?.cancel().catch(() => undefined);
						throw error;
					}
				}
			}
			return ctx;
		});
	}

	private installAssertionHook(): void {
		// wiki-saikou normally replays on an assertion failure before mapping
		// API errors. Mixed failures are not safe to replay.
		this.request.on('afterResponse', (ctx) => {
			const errors = WikiSaikouError.extractMediaWikiApiErrors(ctx);
			const isAssertion = (code: string) => code === 'assertuserfailed' || code === 'assertnameduserfailed';
			if (errors.some(({ code }) => isAssertion(code)) && !errors.every(({ code }) => isAssertion(code))) {
				throw new MediaWikiApiError(errors, ctx);
			}
			return ctx;
		}, true);
	}

	private installValidationHook(): void {
		this.request.on('afterResponse', (ctx) => {
			if (ctx.responseType === 'json' && (!ctx.data || typeof ctx.data !== 'object' || Array.isArray(ctx.data))) {
				throw new FexiosError(FexiosErrorCodes.BODY_TRANSFORM_ERROR, 'Expected a MediaWiki JSON object', ctx);
			}
			const validation = ctx.runtime.customEnv as { [QUERY_VALIDATION_KEY]?: string; [SEARCH_VALIDATION_KEY]?: boolean } | undefined;
			const label = validation?.[QUERY_VALIDATION_KEY];
			const data = ctx.data as { query?: { search?: unknown }; warnings?: unknown } | undefined;
			if ((label || validation?.[SEARCH_VALIDATION_KEY]) && WikiSaikouError.extractMediaWikiApiErrors(ctx).length === 0) {
				if (validation?.[SEARCH_VALIDATION_KEY] && Array.isArray(data?.warnings)
					&& data.warnings.some((warning: { code?: string } | null) => warning?.code && RETRYABLE_SEARCH_CODES.has(warning.code))) {
					throw new FexiosError(FexiosErrorCodes.BODY_TRANSFORM_ERROR, 'MediaWiki search returned a temporary warning or partial results', ctx);
				}
				if (label && !data?.query) {
					throw new FexiosError(FexiosErrorCodes.BODY_TRANSFORM_ERROR, `${label}: missing query in MediaWiki response`, ctx);
				}
				if (validation?.[SEARCH_VALIDATION_KEY] && !data?.warnings && !Array.isArray(data?.query?.search)) {
					throw new FexiosError(FexiosErrorCodes.BODY_TRANSFORM_ERROR, 'MediaWiki search response is missing results', ctx);
				}
			}
			return ctx;
		});
	}

	override async get<T = unknown>(query: MwApiParams, options?: WikiSaikouRequestOptions) {
		const tokenWrite = this.attemptBudget.getStore()?.tokenWrite;
		const policy = this.actionOptions(query, options);
		// wiki-saikou's getToken() passes { retry: 1 }; allow read-level attempts
		// so auto-relogin replays on assertuserfailed are not blocked mid-flight.
		const limit = isTokenQuery(query) ? this.maxReadAttempts : policy.retry;
		const budget: AttemptBudget = { limit, sent: 0, tokenWrite: false };
		const baseShouldRetry = policy.shouldRetry;
		const guardedPolicy = {
			...policy,
			shouldRetry: (error: Error, retryCount: number) => budget.sent < budget.limit && baseShouldRetry(error, retryCount),
		};
		try {
			const slotted = options?.query === undefined
				? requestMainRevisionSlot(query, this.config.defaultParams) : undefined;
			const result = await this.attemptBudget.run(budget, () => super.get<T>(slotted ?? query, guardedPolicy));
			if (slotted) {
				exposeMainRevisionContent(result.data);
			}
			return result;
		} catch (error) {
			if (this.skipRestrictedPageReads && !tokenWrite && options?.query === undefined) {
				markRestrictedPageRead(error, query);
			}
			if (tokenWrite && WikiSaikouError.isBadTokenError(error)) {
				throw new AmbiguousTokenError(error);
			}
			throw error;
		}
	}

	override async post<T = unknown>(data: MwApiParams | URLSearchParams | FormData, options?: WikiSaikouRequestOptions) {
		if (this.attemptBudget.getStore()?.tokenWrite) {
			// postWithToken owns the retry loop; its internal POST must be single-shot.
			try {
				return await super.post<T>(data, { ...options, retry: 1 });
			} catch (error) {
				if (WikiSaikouError.isBadTokenError(error) && !isConfirmedBadToken(error)) {
					throw new AmbiguousTokenError(error);
				}
				throw error;
			}
		}
		const policy = this.actionOptions(data, options);
		const budget: AttemptBudget = { limit: policy.retry, sent: 0, tokenWrite: false };
		const baseShouldRetry = policy.shouldRetry;
		const guardedPolicy = {
			...policy,
			shouldRetry: (error: Error, retryCount: number) => budget.sent < budget.limit && baseShouldRetry(error, retryCount),
		};
		const slotted = !(data instanceof URLSearchParams || data instanceof FormData)
			&& options?.query === undefined
			? requestMainRevisionSlot(data, this.config.defaultParams) : undefined;
		try {
			const result = await this.attemptBudget.run(budget, () => super.post<T>(slotted ?? data, guardedPolicy));
			if (slotted) {
				exposeMainRevisionContent(result.data);
			}
			return result;
		} catch (error) {
			if (this.skipRestrictedPageReads && options?.query === undefined && !(data instanceof URLSearchParams || data instanceof FormData)) {
				markRestrictedPageRead(error, data);
			}
			throw error;
		}
	}

	override async postWithToken<T = unknown>(tokenType: MwTokenName, body: MwApiParams | URLSearchParams | FormData, options?: PostWithTokenOptions) {
		const retry = getAttemptLimit(options?.retry, this.maxWriteAttempts);
		const budget: AttemptBudget = { limit: retry, sent: 0, tokenWrite: true };
		const predicate = writeRetryPredicate(body, options?.fexiosOptions?.query);
		const isLogin = tokenType === 'login' && actionField(body, 'action') === 'login'
			&& options?.fexiosOptions?.query === undefined;
		let loginServerRetries = 0;
		const isLoginServerError = (error: Error) => {
			const status = isLogin ? getLoginErrorResponse(error)?.status : undefined;
			return status !== undefined && status >= 500 && status < 600;
		};
		try {
			return await this.attemptBudget.run(budget, () => super.postWithToken<T>(tokenType, body, {
				...options,
				retry,
				shouldRetry: (error: Error) => budget.sent < budget.limit && (isLoginServerError(error)
					? loginServerRetries < LOGIN_5XX_MAX_RETRIES && !exceedsRetryAfterBudget(error)
					: predicate(error)),
				...isLogin && {
					onRetry: (error: Error, attempt: number) => {
						if (isLoginServerError(error)) {
							loginServerRetries++;
							const site = getWikiSiteLabel(this.config.baseURL);
							logger.warn(`[${site}] 登录重试（${loginServerRetries}/${LOGIN_5XX_MAX_RETRIES}）`, hasPrivateWikiLogs() ? privateWikiError(error) : describeLoginFailure(error));
						}
						(options?.onRetry ?? this.config.onRetry)?.(error, attempt);
					},
				},
				retryDelay: options?.retryDelay ?? readRetryDelay,
			}));
		} catch (error) {
			if (error instanceof AmbiguousTokenError) {
				throw error.original;
			}
			throw error;
		}
	}

	private actionOptions(params: ActionParams, options?: WikiSaikouRequestOptions) {
		const action = getAction(params);
		const queryAction = getAction(options?.query);
		const read = READ_ACTIONS.has(action ?? queryAction ?? this.config.defaultParams.action)
			&& (queryAction === undefined || READ_ACTIONS.has(queryAction));
		return {
			...options,
			retry: getAttemptLimit(options?.retry, read ? this.maxReadAttempts : this.maxWriteAttempts),
			// Never opt an action with side effects into the read retry classifier.
			shouldRetry: read ? options?.shouldRetry ?? isRetryableReadError : writeRetryPredicate(params, options?.query),
			retryDelay: options?.retryDelay ?? readRetryDelay,
			onRetry: options?.onRetry ?? ((error: Error, retryCount: number) => {
				if (retryCount === 0 || (retryCount + 1) % 5 === 0) {
					console.warn(`API request failed (attempt ${retryCount + 1}), retrying: ${wikiLogError(error)}`);
				}
			}),
		};
	}
}
