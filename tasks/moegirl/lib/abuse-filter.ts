import { load } from 'cheerio';
import type { MediaWikiApi } from 'wiki-saikou';
import { isRetryableReadError } from '#lib/api/mediaWikiApi.ts';
import { withRetry } from '#lib/api/retry.ts';
import mapLimit from '#lib/runtime/concurrency.ts';
import logger from '#lib/runtime/logger.ts';

export interface AbuseFilterFormDetails {
	formSnippet: Record<string, unknown>;
	action: string;
}

const VALUE_INPUT_TYPES = new Set([undefined, 'text', 'hidden', 'number']);

/**
 * Normalize AbuseFilter rules for comparison across API (`\n`) and HTML textarea (`\r\n`).
 */
export function normalizeFilterRules(rules: unknown): string {
	return typeof rules === 'string' ? rules.replace(/\r\n?/g, '\n').trim() : '';
}

function readInputValue({ type, value, checked }: Record<string, string | undefined>): string | undefined {
	if (type === 'checkbox' || type === 'radio') {
		return checked !== undefined ? value || '1' : undefined;
	}
	if (VALUE_INPUT_TYPES.has(type)) {
		return value ?? '';
	}
	return undefined;
}

/**
 * Parse the Special:AbuseFilter/<id> HTML editing form into submittable fields and action URL.
 */
export function parseAbuseFilterForm(html: string): AbuseFilterFormDetails {
	const $raw = load(html);
	const editingForm = $raw('#mw-abusefilter-editing-form');
	const $form = editingForm.length ? editingForm : $raw('#mw-content-text form').first();
	const formSnippet: Record<string, unknown> = {};

	for (const el of $form.find('input').toArray()) {
		const { name } = el.attribs;
		if (!name) {
			continue;
		}
		const value = readInputValue(el.attribs);
		if (value !== undefined) {
			formSnippet[name] = value;
		}
	}

	for (const el of $form.find('textarea').toArray()) {
		const { name } = el.attribs;
		if (name) {
			formSnippet[name] = $raw(el).text();
		}
	}

	for (const el of $form.find('select').toArray()) {
		const { name } = el.attribs;
		if (!name) {
			continue;
		}
		const $select = $raw(el);
		const selectedVal = $select.find('option[selected]').attr('value') ?? $select.find('option').first().attr('value');
		if (selectedVal !== undefined) {
			formSnippet[name] = selectedVal;
		}
	}

	return {
		formSnippet,
		action: $form.attr('action') || '',
	};
}

/**
 * Fetch and parse the Special:AbuseFilter/<id> edit form fields and action URL.
 */
export async function getAbuseFilterDetails(api: MediaWikiApi, id: number): Promise<AbuseFilterFormDetails> {
	const { response: { data } } = await withRetry(
		() => api.request.get('/index.php', {
			responseType: 'text',
			query: {
				title: `Special:AbuseFilter/${id}`,
			},
		}),
		10,
		`getAbuseFilterDetails(${id})`,
		isRetryableReadError,
		false,
	);
	const form = parseAbuseFilterForm(typeof data === 'string' ? data : '');
	if (!form.action || !Object.hasOwn(form.formSnippet, 'wpFilterRules')) {
		throw new Error(`Missing edit form for AbuseFilter ${id}`);
	}
	return form;
}

/**
 * Submit an AbuseFilter edit form and verify the HTML response indicates a successful save.
 */
export async function submitAbuseFilterForm(
	api: MediaWikiApi,
	id: number,
	action: string,
	formSnippet: Record<string, unknown>,
	label = `AbuseFilter ${id}`,
): Promise<void> {
	const expectedRules = formSnippet.wpFilterRules;
	if (typeof expectedRules !== 'string') {
		throw new Error(`Missing rules for ${label}`);
	}
	const endpoint = new URL(api.config.baseURL);
	const target = new URL(action, endpoint);
	if (target.origin !== endpoint.origin) {
		throw new Error(`Unexpected form destination for ${label}`);
	}
	const { response: { status, data } } = await api.request.post(target.href, formSnippet, { responseType: 'text' });

	const $ = load(typeof data === 'string' ? data : '');
	const errorMsg = $('.cdx-message--error, .cdx-message--warning, .mw-message-box-error, .mw-message-box-warning, .errorbox, .warningbox, .error').text().trim();
	const stillEditing = $('#mw-abusefilter-editing-form').length > 0;
	const successMsg = $('.cdx-message--success, .mw-message-box-success, .successbox').text().trim();

	if (errorMsg || stillEditing) {
		throw new Error(`Failed to confirm save for ${label} (HTTP ${status}): server rejected the save or returned the editing form`);
	}
	if (successMsg) {
		logger.success(`Updated ${label}.`);
		return;
	}

	const { data: saved } = await api.post<{ query?: { abusefilters?: Array<{ id: number; pattern?: string }> } }>({
		list: 'abusefilters',
		abfstartid: id,
		abfendid: id,
		abflimit: 1,
		abfprop: 'id|pattern',
		maxage: 0,
		smaxage: 0,
	}, { onRetry: () => {} });
	const savedRules = saved.query?.abusefilters?.find((filter) => filter.id === id)?.pattern;
	if (typeof savedRules !== 'string' || normalizeFilterRules(savedRules) !== normalizeFilterRules(expectedRules)) {
		throw new Error(`Failed to confirm save for ${label} (HTTP ${status}): saved rules could not be verified`);
	}
	logger.info(`Verified the saved rules for ${label}.`);
}

export async function syncAbuseFilterRules(
	api: MediaWikiApi,
	site: string,
	updates: Array<{ id: number; current: string; desired: string }>,
): Promise<number> {
	const outcomes = await mapLimit(updates, 5, async ({ id, current, desired }) => {
		const label = `${site} abuse filter ${id}`;
		let operation = 'read the edit form';
		try {
			const { formSnippet, action } = await getAbuseFilterDetails(api, id);
			if (normalizeFilterRules(formSnippet.wpFilterRules) !== normalizeFilterRules(current)) {
				console.error(`${label} changed during synchronization`);
				return false;
			}
			formSnippet.wpFilterRules = desired;
			operation = 'save and verify the rules';
			await submitAbuseFilterForm(api, id, action, formSnippet, label);
			return true;
		} catch {
			// Server errors can contain the submitted filter rules.
			console.error(`Could not ${operation} for ${label}`);
			return false;
		}
	});
	return outcomes.filter((success) => !success).length;
}
