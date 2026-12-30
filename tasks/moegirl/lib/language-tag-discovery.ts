import type { MediaWikiApi, MwApiResponse } from 'wiki-saikou';
import paginate from '#lib/api/paginate.ts';
import splitAndJoin from '#lib/runtime/splitAndJoin.ts';
import { isLanguageTagNamespace, isValidLanguageTagPageId, languageTagNamespaces, type LanguageTagPage } from './language-tag-incremental.ts';

function rememberCurrentCandidate(current: Map<number, LanguageTagPage>, page: LanguageTagPage): void {
	if (!isLanguageTagNamespace(page.ns) || !isValidLanguageTagPageId(page.pageid) || page.missing) {
		return;
	}
	const previous = current.get(page.pageid);
	if (!previous || (page.revisions?.[0]?.timestamp ?? '') > (previous.revisions?.[0]?.timestamp ?? '')) {
		current.set(page.pageid, page);
	}
}

type CandidateQuery = { curtimestamp?: string; query?: { pages?: LanguageTagPage[] } };

function requireScanStart(timestamp: string | undefined): string {
	if (!timestamp || !Number.isFinite(Date.parse(timestamp))) {
		throw new Error('首次候选查询未取得萌百服务器时间，停止生成报告。');
	}
	return timestamp;
}

function candidatePages(response: MwApiResponse<CandidateQuery>): LanguageTagPage[] {
	const candidates = response.query?.pages;
	if (candidates === undefined ? !Object.hasOwn(response, 'batchcomplete') && !response.continue : !Array.isArray(candidates)) {
		throw new Error('候选查询响应异常，未更新报告。');
	}
	return candidates ?? [];
}

/** Discover current transclusions together with the first server timestamp that anchors the scan. */
export async function discoverLanguageTagCandidates(
	api: MediaWikiApi,
	templateTitles: string[],
): Promise<{ scanStart: string; current: Map<number, LanguageTagPage> }> {
	let scanStart: string | undefined;
	const current = new Map<number, LanguageTagPage>();
	for (const titles of splitAndJoin(templateTitles, 50)) {
		for await (const response of paginate<CandidateQuery>(api, {
			action: 'query',
			generator: 'transcludedin',
			titles,
			gtinamespace: languageTagNamespaces.join('|'),
			gtishow: '!redirect',
			gtilimit: 'max',
			prop: 'revisions',
			rvprop: 'timestamp',
			curtimestamp: true,
			formatversion: 2,
		})) {
			scanStart ??= requireScanStart(response.curtimestamp);
			for (const page of candidatePages(response)) {
				rememberCurrentCandidate(current, page);
			}
		}
	}
	if (scanStart === undefined) {
		throw new Error('未执行萌百候选查询，停止生成报告。');
	}
	return { scanStart, current };
}
