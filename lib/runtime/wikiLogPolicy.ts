import { AsyncLocalStorage } from 'node:async_hooks';
import { MediaWikiApiError } from 'wiki-saikou';

const privateWikiLogs = new AsyncLocalStorage<boolean>();
const denied = new Set(['permissiondenied', 'accessdenied', 'readapidenied', 'notloggedin', 'assertuserfailed', 'assertnameduserfailed', 'assertbotfailed', 'badtoken', 'protectedpage', 'cascadeprotected', 'protectednamespace', 'titleprotected']);
const conflict = new Set(['editconflict', 'articleexists']);
const temporary = new Set(['maxlag', 'ratelimited', 'readonly']);

export function withPrivateWikiLogs<T>(fn: () => T): T {
	return privateWikiLogs.run(true, fn);
}

export function hasPrivateWikiLogs(): boolean {
	return privateWikiLogs.getStore() === true;
}

type HttpStatus = { status?: unknown; response?: { status?: unknown }; rawResponse?: { status?: unknown } };

/** Do not read an error's message, body, URL, request, or arbitrary API code in private mode. */
export function privateWikiError(error: unknown): string {
	const record = typeof error === 'object' && error !== null
		? error as HttpStatus & { context?: HttpStatus }
		: undefined;
	const status = [record?.response?.status, record?.rawResponse?.status, record?.context?.response?.status,
		record?.context?.rawResponse?.status, record?.status]
		.find((value): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599);
	const codes = MediaWikiApiError.is(error) ? error.errors.map(({ code }) => code) : [];
	let category = '操作失败';
	if (status === 401 || status === 403 || codes.some((code) => denied.has(code))) {
		category = '授权或页面权限不足';
	} else if (status === 409 || codes.some((code) => conflict.has(code))) {
		category = '写入冲突';
	} else if (status === 429 || codes.some((code) => temporary.has(code))) {
		category = '站点限流或暂不可写';
	} else if (status !== undefined && status >= 500) {
		category = '服务端错误';
	}
	return status === undefined ? category : `${category}（HTTP ${status}）`;
}

export function wikiLogError(error: unknown): string {
	return hasPrivateWikiLogs() ? privateWikiError(error) : error instanceof Error ? error.message : String(error);
}
