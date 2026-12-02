import { useParserConfig } from '#lib/config/parser/useParser.ts';

/**
 * Register `lib/config/parser/qiuwen.json` and activate `Parser.config = 'qiuwen'`.
 */
export function useQiuwenParser() {
	return useParserConfig('qiuwen');
}
