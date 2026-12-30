import { MediaWikiApiError, type MwApiParams } from 'wiki-saikou';
import { logProtectedRead } from '#lib/runtime/wikiWriteSummary.ts';

const restrictedReads = new WeakSet<object>();

export function isSinglePageAccessDenial(error: unknown): error is MediaWikiApiError {
	return MediaWikiApiError.is(error) && error.errors.length > 0
		&& error.errors.every(({ code, module }) => code === 'accessdenied' && module !== 'main');
}

export function isRevisionContentQuery(params: MwApiParams): boolean {
	const has = (value: unknown, key: string) => Array.isArray(value) ? value.includes(key)
		: typeof value === 'string' && value.split('|').includes(key);
	return (params.action === undefined || params.action === 'query')
		&& has(params.prop, 'revisions') && has(params.rvprop, 'content');
}

function isSinglePageParseRequest(params: MwApiParams): boolean {
	return params.action === 'parse' && (params.page !== undefined || params.pageid !== undefined || params.oldid !== undefined);
}

/** Mark a refusal only at the opted-in wiki's content-read boundary. */
export function markRestrictedPageRead(error: unknown, params: MwApiParams): void {
	if ((isRevisionContentQuery(params) || isSinglePageParseRequest(params)) && isSinglePageAccessDenial(error)) {
		restrictedReads.add(error);
	}
}

export function isRestrictedPageRead(error: unknown): error is MediaWikiApiError {
	return MediaWikiApiError.is(error) && restrictedReads.has(error);
}

export function warnRestrictedPageRead(error: unknown, target: string): boolean {
	if (!isRestrictedPageRead(error)) {
		return false;
	}
	logProtectedRead(target, 'accessdenied', error.message || 'API 未提供拒绝详情');
	return true;
}

export async function withReadablePage<T>(target: string, read: () => Promise<T>): Promise<T | undefined> {
	try {
		return await read();
	} catch (error) {
		if (!warnRestrictedPageRead(error, target)) {
			throw error;
		}
		return undefined;
	}
}
