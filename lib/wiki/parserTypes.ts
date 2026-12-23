import type Parser from 'wikiparser-node';

export type WikiToken = ReturnType<typeof Parser.parse>;
export type AstRange = ReturnType<WikiToken['createRange']>;

export type {
	CategoryToken,
	ConverterToken,
	ExtToken,
	LinkToken,
	ParameterToken,
	RedirectTargetToken,
	TranscludeToken,
} from 'wikiparser-node';
