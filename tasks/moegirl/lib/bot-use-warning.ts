import { createHash } from 'node:crypto';
import type { MediaWikiApi } from 'wiki-saikou';
import paginate from '#lib/api/paginate.ts';

export const warningTemplate = 'Template:Bot use warning';

export interface WarningDependencyPage {
	pageid?: number;
	title: string;
	ns: number;
	contentmodel?: string;
	missing?: boolean;
	invalid?: boolean;
}

export function dependencyQueries(dependencies: readonly string[]) {
	const ids: string[] = [];
	const titles: string[] = [];
	for (const reference of new Set(dependencies)) {
		if (/^[1-9]\d*$/u.test(reference)) {
			ids.push(reference);
		} else {
			titles.push(reference);
		}
	}
	return [...titles.length ? [{ titles }] : [], ...ids.length ? [{ pageids: ids }] : []];
}

export function needsWarningCheck(page: WarningDependencyPage): page is WarningDependencyPage & { pageid: number } {
	return !page.missing && !page.invalid && typeof page.pageid === 'number' && page.pageid > 0
		// A warning cannot be transcluded into JSON or an interface resource.
		&& ['wikitext', 'Scribunto'].includes(page.contentmodel ?? '');
}

export async function collectMissingWarnings(api: MediaWikiApi, references: readonly string[]): Promise<WarningDependencyPage[]> {
	const pages = new Map<number, WarningDependencyPage>();
	for (const query of dependencyQueries(references)) {
		const { data } = await api.post<{ warnings?: unknown; query?: { pages?: WarningDependencyPage[] } }>({
			...query, prop: 'info', redirects: true, formatversion: 2,
		});
		if (data.warnings || !Array.isArray(data.query?.pages)) {
			throw new Error('萌百未返回完整的依赖页信息');
		}
		for (const page of data.query.pages) {
			if (page.missing || page.invalid) {
				console.warn(`未找到依赖页：${page.title}`);
			} else if (needsWarningCheck(page)) {
				pages.set(page.pageid, page);
			}
		}
	}
	if (!pages.size) {
		return [];
	}
	// Use the wiki's transclusion index so warnings on an embedded /doc count too.
	for await (const data of paginate<{ warnings?: unknown; query?: { embeddedin?: Array<{ pageid: number }> } }>(api, {
		list: 'embeddedin', eititle: warningTemplate, eilimit: 'max', formatversion: 2,
	})) {
		if (data.warnings || !Array.isArray(data.query?.embeddedin)) {
			throw new Error('萌百未返回完整的警告模板嵌入名单');
		}
		for (const { pageid } of data.query.embeddedin) {
			pages.delete(pageid);
		}
	}
	return [...pages.values()].sort((a, b) => a.title.localeCompare(b.title, 'zh'));
}

export function buildWarningNotice(pages: readonly WarningDependencyPage[]) {
	const ids = pages.map(({ pageid }) => pageid).sort((a, b) => Number(a) - Number(b));
	const marker = `<!-- wikibots-bot-use-warning:${createHash('sha256').update(JSON.stringify(ids)).digest('hex')} -->`;
	const text = [
		marker,
		`以下 ${pages.length} 个 WikiBots 依赖页面未嵌入 {{tl|Bot use warning}}，请检查是否需要补上：`,
		...pages.map(({ title }) => `* [[:${title}]]`),
		'',
		'~~~~',
	].join('\n');
	return { marker, text };
}
