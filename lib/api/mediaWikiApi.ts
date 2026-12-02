import {
	FexiosError,
	FexiosErrorCodes,
	MediaWikiApi,
	MediaWikiApiError,
	createRetryDelay,
	isRetryableTransportError,
	parseRetryAfterMs,
	type MediaWikiNodeInitConfig,
	type MwApiParams,
	type WikiSaikouRequestOptions,
} from 'wiki-saikou';

const READ_ACTIONS = new Set<unknown>(['query', 'parse']);
const RETRYABLE_API_ERRORS = new Set(['maxlag', 'ratelimited', 'internal_api_error']);
const GLOBAL_READ_DENIAL_CODES = new Set(['readapidenied', 'action-notallowed', 'notloggedin', 'assertuserfailed', 'assertbotfailed']);
const PARSE_DENIAL_CODES = new Set(['action-notallowed', 'unknownaction', 'permissiondenied', 'accessdenied']);

export const readRetryDelay = createRetryDelay({ baseDelayMs: 1_000, maxDelayMs: 15_000, jitter: true });

function getHttpStatus(error: Error): number | undefined {
	const err = error as {
		response?: { status?: number };
		rawResponse?: { status?: number };
		context?: { response?: { status?: number }; rawResponse?: { status?: number } };
	};
	return err.response?.status ?? err.rawResponse?.status ?? err.context?.response?.status ?? err.context?.rawResponse?.status;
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

export const MAX_RETRY_AFTER_MS = 300_000;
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

export function isRetryableReadError(error: unknown): boolean {
	if (!(error instanceof Error) || error instanceof RateLimitBudgetExceededError) {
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

function getAction(params?: WikiSaikouRequestOptions['query'] | MwApiParams | FormData): unknown {
	if (params instanceof URLSearchParams || params instanceof FormData) {
		const actions = params.getAll('action');
		return actions.length <= 1 ? actions[0] : actions;
	}
	return params?.action;
}

export type BotMediaWikiConfig = MediaWikiNodeInitConfig & {
	minRequestIntervalMs?: number;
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
	constructor({ minRequestIntervalMs = 0, requestPacer, ...config }: BotMediaWikiConfig) {
		super({ throwOnApiError: true, ...config });
		const pacer = requestPacer ?? (minRequestIntervalMs > 0 ? createRequestPacer(minRequestIntervalMs) : undefined);
		if (pacer) {
			this.request.on('beforeActualFetch', async (ctx) => {
				await pacer.waitForSlot();
				return ctx;
			});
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
		this.request.on('afterResponse', (ctx) => {
			if (ctx.responseType === 'json' && (!ctx.data || typeof ctx.data !== 'object' || Array.isArray(ctx.data))) {
				throw new FexiosError(FexiosErrorCodes.BODY_TRANSFORM_ERROR, 'Expected a MediaWiki JSON object', ctx);
			}
			return ctx;
		});
	}

	override get<T = unknown>(query: MwApiParams, options?: WikiSaikouRequestOptions) {
		return super.get<T>(query, this.readOptions(getAction(query), options));
	}

	override post<T = unknown>(data: MwApiParams | URLSearchParams | FormData, options?: WikiSaikouRequestOptions) {
		return super.post<T>(data, this.readOptions(getAction(data), options));
	}

	// Attach transport retries to individual reads so token-authenticated writes cannot inherit them.
	private readOptions(action: unknown, options?: WikiSaikouRequestOptions): WikiSaikouRequestOptions | undefined {
		const queryAction = getAction(options?.query);
		if (!READ_ACTIONS.has(action ?? queryAction ?? this.config.defaultParams.action)
			|| queryAction !== undefined && !READ_ACTIONS.has(queryAction)) {
			return options;
		}
		return {
			retry: 15,
			shouldRetry: isRetryableReadError,
			retryDelay: readRetryDelay,
			onRetry: (error, retryCount) => {
				if (retryCount === 0 || (retryCount + 1) % 5 === 0) {
					console.warn(`API request failed (attempt ${retryCount + 1}), retrying: ${error.message}`);
				}
			},
			...options,
		};
	}
}
