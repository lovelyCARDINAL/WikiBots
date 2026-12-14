import { useBwikiParser } from './parser.ts';

/** Check direct template calls, not transclusions through another template. */
export function findNs2dNomination(source: string): string | null | undefined {
	const parser = useBwikiParser('valorant');
	const direct = parser.parse(source).querySelectorAll('template').filter(
		(token) => token.name === 'Template:Ns2d' && token.parentNode?.type === 'root',
	);
	if (direct.length > 1) {
		return undefined;
	}
	return direct.length ? String(direct[0]) : null;
}
