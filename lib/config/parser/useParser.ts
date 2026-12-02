import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Parser from 'wikiparser-node';

const CONFIG_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Register `lib/config` in `Parser.configPaths` (when needed) and activate `configName`.
 */
export function useParserConfig(configName: string): typeof Parser {
	if (!Parser.configPaths.includes(CONFIG_DIR)) {
		Parser.configPaths.push(CONFIG_DIR);
	}
	Parser.config = configName.replaceAll(':', '/');
	return Parser;
}
