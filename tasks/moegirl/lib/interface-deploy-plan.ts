import type { SkippedInterfaceSite } from './interface-deploy-site.ts';
import { canonicalInterfaceTitle, type CurrentInterfacePage, gadgetsDefinitionTitle, hasInterfaceUnusedMarker, type InterfaceSite, isInterfaceResourceTitle, isInterfaceWidgetTitle, type PlannedInterfaceEdit } from './interface-deploy.ts';
import { definitionResourceTitles } from './interface-gadgets-definition.ts';

export interface InterfaceCheck {
	site: InterfaceSite;
	title: string;
	baseRevision: number | null;
}
export interface InterfaceRetirement {
	site: InterfaceSite;
	title: string;
	baseRevision: number;
	summary: string;
}
export interface InterfaceDeployPlan {
	commit: string;
	skippedSites: SkippedInterfaceSite[];
	retiredEdits: InterfaceRetirement[];
	edits: PlannedInterfaceEdit[];
	checks: InterfaceCheck[];
}

function checkDefinitions(plan: Pick<InterfaceDeployPlan, 'edits' | 'checks'>) {
	const expectedKeys = new Set(plan.edits.filter(({ title }) => title === gadgetsDefinitionTitle).flatMap(({ site, text }) => definitionResourceTitles(text).map((title) => `${site}/${canonicalInterfaceTitle(title)}`)));
	const actualKeys = new Set(plan.checks.map(({ site, title }) => `${site}/${canonicalInterfaceTitle(title)}`));
	const scheduled = new Set(plan.edits.filter(({ baseRevision }) => baseRevision === null)
		.map(({ site, title }) => `${site}/${canonicalInterfaceTitle(title)}`));
	return actualKeys.size === plan.checks.length && actualKeys.size === expectedKeys.size
		&& plan.checks.every(({ site, title, baseRevision }) => {
			const key = `${site}/${canonicalInterfaceTitle(title)}`;
			return expectedKeys.has(key) && (baseRevision !== null || scheduled.has(key));
		});
}

function validSummary(summary: unknown): boolean {
	return typeof summary === 'string' && !!summary.trim() && Buffer.byteLength(summary) <= 500;
}

function validRevision(revision: number): boolean {
	return Number.isSafeInteger(revision) && revision > 0;
}

function validRetirement(edit: InterfaceRetirement, selectedSites: readonly InterfaceSite[], wanted: string): boolean {
	if (!selectedSites.includes(edit.site) || !isInterfaceResourceTitle(edit.title) && !isInterfaceWidgetTitle(edit.title)) {
		return false;
	}
	if (wanted && wanted !== canonicalInterfaceTitle(edit.title)) {
		return false;
	}
	return validRevision(edit.baseRevision) && validSummary(edit.summary);
}

function validEdit(edit: PlannedInterfaceEdit, selectedSites: readonly InterfaceSite[], requestedPage: string): boolean {
	if (!isInterfaceResourceTitle(edit.title) && !isInterfaceWidgetTitle(edit.title) && edit.title !== gadgetsDefinitionTitle) {
		return false;
	}
	if (!selectedSites.includes(edit.site) || requestedPage && canonicalInterfaceTitle(requestedPage) !== canonicalInterfaceTitle(edit.title)) {
		return false;
	}
	if (!edit.text.trim() || !validSummary(edit.summary)) {
		return false;
	}
	if (edit.title === gadgetsDefinitionTitle && edit.baseRevision === null) {
		return false;
	}
	return edit.baseRevision === null || validRevision(edit.baseRevision);
}

function validCheck(check: InterfaceCheck, selectedSites: readonly InterfaceSite[]): boolean {
	if (!selectedSites.includes(check.site) || !check.title.startsWith('MediaWiki:Gadget-') || !isInterfaceResourceTitle(check.title)) {
		return false;
	}
	return check.baseRevision === null || validRevision(check.baseRevision);
}

function validSkippedSite({ site, reason }: SkippedInterfaceSite, selectedSites: readonly InterfaceSite[]): boolean {
	return selectedSites.includes(site) && typeof reason === 'string' && !!reason.trim() && !/[\r\n]/u.test(reason);
}

export function validateInterfaceDeployPlan(plan: InterfaceDeployPlan, selectedSites: readonly InterfaceSite[], requestedPage: string): Set<InterfaceSite> {
	const { commit, edits, retiredEdits, checks, skippedSites } = plan;
	if (!/^[a-f0-9]{40}$/.test(commit) || !Array.isArray(edits) || !Array.isArray(retiredEdits) || !Array.isArray(checks) || !Array.isArray(skippedSites)) {
		throw new Error('发布计划无效，拒绝写入。');
	}
	const unavailable = new Set(skippedSites.map(({ site }) => site));
	if (unavailable.size !== skippedSites.length || skippedSites.some((site) => !validSkippedSite(site, selectedSites))
		|| [...edits, ...retiredEdits, ...checks].some(({ site }) => unavailable.has(site))) {
		throw new Error('跳过站点的发布计划无效，拒绝写入。');
	}
	const wanted = canonicalInterfaceTitle(requestedPage);
	if (retiredEdits.some((edit) => !validRetirement(edit, selectedSites, wanted))
		|| new Set([...edits, ...retiredEdits].map(({ site, title }) => `${site}/${canonicalInterfaceTitle(title)}`)).size !== edits.length + retiredEdits.length) {
		throw new Error('退役标记计划无效或与发布清单重叠，拒绝写入。');
	}
	if (edits.some((edit) => !validEdit(edit, selectedSites, requestedPage))
		|| checks.some((check) => !validCheck(check, selectedSites))
		|| !checkDefinitions({ edits, checks })) {
		throw new Error('发布清单无效，拒绝写入');
	}
	return unavailable;
}

// The content model must agree with the gadget file extension.
export function definitionResourceModel(title: string): string {
	const ext = title.slice(title.lastIndexOf('.') + 1);
	return ext === 'js' ? 'javascript' : ext;
}

export function collectDefinitionChecks(
	site: InterfaceSite,
	references: readonly string[],
	assetEdits: readonly PlannedInterfaceEdit[],
	current: ReadonlyMap<string, CurrentInterfacePage>,
): InterfaceCheck[] {
	const checks: InterfaceCheck[] = [];
	const byTitle = new Map(assetEdits.map((edit) => [edit.title, edit]));
	for (const title of references) {
		const page = current.get(title);
		const rev = page?.revisions?.[0];
		const revision = rev?.revid;
		const planned = byTitle.get(title);
		const error = () => new Error(`${site} 的定义引用未就绪的资源：${title}`);
		if (!page || page.ns !== 8 || page.invalid || page.redirect) {
			throw error();
		}
		if (revision && rev.slots?.main?.contentmodel !== definitionResourceModel(title)) {
			throw error();
		}
		if (!planned && hasInterfaceUnusedMarker(title, page)) {
			throw error();
		}
		if (!revision && !(page.missing && planned && planned.baseRevision === null)) {
			throw error();
		}
		checks.push({ site, title, baseRevision: revision ?? null });
	}
	return checks;
}
