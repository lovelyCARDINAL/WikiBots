import Parser from 'wikiparser-node';
import type { CategoryToken, WikiToken } from './parserTypes.ts';

function removeCategory(category: CategoryToken): void {
	const prev = category.previousSibling;
	const next = category.nextSibling;
	const atLineStart = !prev || prev.type === 'text' && /\n$/.test(prev.data);
	if (atLineStart && next?.type === 'text' && next.data.startsWith('\n')) {
		next.replaceData(next.data.slice(1));
	}
	category.remove();
}

export function updatePageCategories(wikitext: WikiToken, target: string, variants: Set<string>, keepCategoryLinks = false): void {
	const targetName = Parser.normalizeTitle(`Category:${target}`).getTitle();
	const variantNames = new Set(Array.from(variants, (item) => Parser.normalizeTitle(`Category:${item}`).getTitle()));
	const categories = wikitext.querySelectorAll<CategoryToken>('category');
	let targetCategory = categories.find((cat) => Parser.normalizeTitle(cat.name).getTitle() === targetName);
	for (const category of categories) {
		if (category === targetCategory || !variantNames.has(Parser.normalizeTitle(category.name).getTitle())) {
			continue;
		}
		if (targetCategory && !keepCategoryLinks) {
			if (!targetCategory.sortkey && category.sortkey) {
				targetCategory.setSortkey(category.sortkey);
			}
			removeCategory(category);
		} else {
			category.setTarget(`Category:${target}`);
			targetCategory = category;
		}
	}
}
