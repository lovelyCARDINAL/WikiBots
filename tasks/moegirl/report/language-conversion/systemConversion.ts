export interface SystemConversionIndex {
	keys: Set<string>;
	maxKeyLength: number;
}

const ZH_CONVERSION_URLS = [
	'https://raw.githubusercontent.com/wikimedia/mediawiki/master/includes/Languages/Data/ZhConversion.php',
	'https://raw.githubusercontent.com/wikimedia/mediawiki/REL1_43/includes/languages/data/ZhConversion.php',
];

function unescapePhpSingleQuoted(raw: string): string {
	return raw.replace(/\\([\\'])/g, '$1');
}

/**
 * Parse MediaWiki's `ZhConversion.php` table definitions into a lookup set of source keys
 * and the maximum key length for sliding-window safety checks.
 */
export function parseZhConversionPhp(phpSource: string): SystemConversionIndex {
	const keys = new Set<string>();
	let maxKeyLength = 0;

	const tableRe = /\b(?:public\s+const\s+|public\s+static\s+\$|\$)?(?:ZH_TO_\w+|zh2\w+)\s*=\s*\[([^[\]]+)\]/g;
	const pairRe = /'((?:\\.|[^'\\])*)'\s*=>\s*'((?:\\.|[^'\\])*)'/g;

	for (const tableMatch of phpSource.matchAll(tableRe)) {
		const body = tableMatch[1];
		for (const pairMatch of body.matchAll(pairRe)) {
			const key = unescapePhpSingleQuoted(pairMatch[1]);
			if (!key) {
				continue;
			}
			keys.add(key);
			if (key.length > maxKeyLength) {
				maxKeyLength = key.length;
			}
		}
	}

	return { keys, maxKeyLength };
}

/**
 * Fetch and parse MediaWiki's `ZhConversion.php` conversion tables.
 * Returns `null` if all upstream URLs fail or yield no entries.
 */
export async function fetchSystemConversionIndex(
	fetchFn: typeof fetch = globalThis.fetch,
): Promise<SystemConversionIndex | null> {
	for (const url of ZH_CONVERSION_URLS) {
		try {
			const res = await fetchFn(url, { signal: AbortSignal.timeout(30_000) });
			if (!res.ok) {
				continue;
			}
			const source = await res.text();
			const index = parseZhConversionPhp(source);
			if (index.keys.size > 0) {
				return index;
			}
		} catch {
			// Try fallback URL
		}
	}

	console.warn('Failed to fetch ZhConversion.php; skipping plain inline converter stripping.');
	return null;
}
