import { load } from 'cheerio';
import { MediaWikiApiError, type MediaWikiApi } from 'wiki-saikou';
import { normalizeAnchor, reduceSectionTitle } from './index.ts';

const HAS_HAN = /\p{Script=Han}/u;
const BATCH_SIZE = 100;
const PARSE_DENIAL_CODES = new Set(['action-notallowed', 'unknownaction', 'permissiondenied', 'accessdenied']);
const WIKITEXT_ESCAPE_MAP: Record<string, string> = {
	'&': '&amp;',
	'<': '&lt;',
	'>': '&gt;',
	'[': '&#91;',
	']': '&#93;',
	'{': '&#123;',
	'}': '&#125;',
	"'": '&#39;',
	'=': '&#61;',
	'*': '&#42;',
	'#': '&#35;',
	':': '&#58;',
	';': '&#59;',
	'|': '&#124;',
	'~': '&#126;',
	_: '&#95;',
};

async function fetchConversions(api: MediaWikiApi, anchors: string[]): Promise<Map<string, string>> {
	const wikitext = anchors.map((anchor, i) => {
		const escaped = anchor.replace(/[&<>[\]{}'=*#:;|~_]/g, (character) => WIKITEXT_ESCAPE_MAP[character]);
		return `<span id="wbv-${i}">${escaped}</span>`;
	}).join('\n');
	const { data } = await api.post<{ parse?: { text?: string } }>({
		action: 'parse',
		text: wikitext,
		contentmodel: 'wikitext',
		prop: 'text',
		disablelimitreport: true,
		disableeditsection: true,
		disabletoc: true,
		variant: 'zh-hans',
	}, { retry: 15 });
	if (typeof data?.parse?.text !== 'string') {
		throw new Error('MediaWiki parse returned no HTML.');
	}
	const $ = load(data.parse.text);
	const converted = new Map<string, string>();
	for (const [i, anchor] of anchors.entries()) {
		const span = $(`span#wbv-${i}`);
		if (span.length === 1 && span.text().trim()) {
			converted.set(anchor, span.text());
		}
	}
	return converted;
}

type ConvertAnchors = (anchors: string[]) => Promise<Map<string, string>>;

/**
 * Share one queue and cache across the run, including misses, so concurrent
 * candidate pages can submit different anchors in the same parse request.
 */
function createConverter(api: MediaWikiApi): ConvertAnchors {
	const cache = new Map<string, Promise<string | undefined>>();
	const queued = new Map<string, (value: string | undefined) => void>();
	let flushing = false;
	let failure: { error: unknown; denied: boolean } | undefined;

	function recordFailure(error: unknown): void {
		const denied = MediaWikiApiError.is(error) && error.errors.length > 0
			&& error.errors.every(({ code }) => PARSE_DENIAL_CODES.has(code));
		failure = { error, denied };
		if (denied) {
			console.warn('Anchor variant conversion unavailable:', error instanceof Error ? error.message : String(error));
		}
	}

	async function flush(): Promise<void> {
		try {
			while (queued.size) {
				const batch = [...queued.keys()].slice(0, BATCH_SIZE);
				let converted = new Map<string, string>();
				if (!failure) {
					try {
						converted = await fetchConversions(api, batch);
					} catch (error) {
						recordFailure(error);
					}
				}
				for (const anchor of batch) {
					queued.get(anchor)?.(converted.get(anchor));
					queued.delete(anchor);
				}
			}
		} finally {
			flushing = false;
		}
	}

	return async (anchors) => {
		const entries = anchors.map(async (anchor) => {
			let pending = cache.get(anchor);
			if (!pending && !failure) {
				const { promise, resolve } = Promise.withResolvers<string | undefined>();
				pending = promise;
				cache.set(anchor, promise);
				queued.set(anchor, resolve);
			}
			return [anchor, await pending] as const;
		});
		if (queued.size && !flushing) {
			flushing = true;
			queueMicrotask(() => { void flush(); });
		}
		const results = await Promise.all(entries);
		if (failure && !failure.denied) {
			// Let the job retain its checkpoint, without spending a new retry budget on every backlink.
			throw failure.error;
		}
		const converted = new Map<string, string>();
		for (const [anchor, value] of results) {
			if (value !== undefined) {
				converted.set(anchor, value);
			}
		}
		return converted;
	};
}

function indexConversions(
	converted: Map<string, string>,
	keyOf: (value: string) => string,
	minimumLength = 1,
): Map<string, string | null> {
	const index = new Map<string, string | null>();
	for (const [anchor, value] of converted) {
		const key = keyOf(value);
		if (key.length >= minimumLength) {
			index.set(key, index.has(key) ? null : anchor);
		}
	}
	return index;
}

interface VariantIndex {
	exact: Map<string, string | null>;
	reduced: Map<string, string | null>;
}

async function buildVariantIndex(convert: ConvertAnchors, anchors: string[]): Promise<VariantIndex | undefined> {
	const converted = await convert(anchors);
	if (converted.size !== anchors.length) {
		// A missing result may hide a second current anchor with the same conversion.
		return undefined;
	}
	return {
		exact: indexConversions(converted, normalizeAnchor),
		reduced: indexConversions(converted, reduceSectionTitle, 2),
	};
}

function matchVariant(anchor: string, converted: string, index: VariantIndex): string | undefined {
	const exactKey = normalizeAnchor(converted);
	const exact = index.exact.get(exactKey);
	// Simplification is many-to-one. Require a direct variant of an endpoint
	// instead of treating two different traditional spellings as equivalent.
	if (exact !== undefined) {
		return exact && (exactKey === normalizeAnchor(exact) || exactKey === normalizeAnchor(anchor)) ? exact : undefined;
	}
	const reducedKey = reduceSectionTitle(converted);
	const reduced = index.reduced.get(reducedKey);
	return reduced && (reducedKey === reduceSectionTitle(reduced) || reducedKey === reduceSectionTitle(anchor))
		? reduced
		: undefined;
}

export type ResolveVariantRenames = (
	missingAnchors: ReadonlySet<string>,
	finalAnchors: ReadonlySet<string>,
) => Promise<Map<string, string>>;

export function createVariantRenameResolver(api: MediaWikiApi): ResolveVariantRenames {
	const convert = createConverter(api);
	const indexes = new WeakMap<ReadonlySet<string>, Promise<VariantIndex | undefined>>();
	return async (missingAnchors, finalAnchors) => {
		const resolved = new Map<string, string>();
		const missing = [...missingAnchors].filter((anchor) => HAS_HAN.test(anchor) && !finalAnchors.has(anchor));
		if (!missing.length) {
			return resolved;
		}
		let indexPromise = indexes.get(finalAnchors);
		if (!indexPromise) {
			const current = [...finalAnchors].filter((anchor) => HAS_HAN.test(anchor));
			if (!current.length) {
				return resolved;
			}
			indexPromise = buildVariantIndex(convert, current);
			indexes.set(finalAnchors, indexPromise);
		}
		const [index, converted] = await Promise.all([indexPromise, convert(missing)]);
		if (!index) {
			return resolved;
		}
		for (const [anchor, value] of converted) {
			const match = matchVariant(anchor, value, index);
			if (match && match !== anchor) {
				resolved.set(anchor, match);
			}
		}
		return resolved;
	};
}
