import type { BwikiSiteKey } from '#lib/config/index.ts';
import { useParserConfig } from '#lib/config/parser/useParser.ts';

/**
 * Register the BWIKI subsite parser config (e.g. `bwiki:valorant` -> `lib/config/parser/bwiki/valorant.json`).
 */
export function useBwikiParser(site: BwikiSiteKey) {
	return useParserConfig(`bwiki:${site}`);
}
