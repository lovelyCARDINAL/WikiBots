import type Parser from 'wikiparser-node';

export type WikiToken = ReturnType<typeof Parser.parse>;
export type AstRange = ReturnType<WikiToken['createRange']>;

// The CommonJS entry point mixes export = with type re-exports, which TypeScript 7 does not merge.
export type {
	CategoryToken,
	ConverterToken,
	ExtToken,
	LinkToken,
	ParameterToken,
	RedirectTargetToken,
	TranscludeToken,
} from 'wikiparser-node/dist/internal.js';
