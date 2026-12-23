import { selectAll as selectAllNodes, selectOne as selectOneNode } from 'css-select';
import { parse, serialize } from 'parse5';
import { adapter, type Htmlparser2TreeAdapterMap } from 'parse5-htmlparser2-tree-adapter';

type Node = Htmlparser2TreeAdapterMap['node'];
type Element = Htmlparser2TreeAdapterMap['element'];

export { textContent } from 'domutils';

// Keep the HTML5 parser previously used by Cheerio, but use the maintained
// selector and DOM utilities directly (Cheerio 1.2 still requires domutils 3).
export function parseHtml(html: string) {
	return parse(html, { treeAdapter: adapter });
}

export function serializeHtml(node: Htmlparser2TreeAdapterMap['parentNode']): string {
	return serialize(node, { treeAdapter: adapter });
}

export function selectAll(selector: string, root: Node): Element[] {
	return selectAllNodes<Node, Element>(selector, root);
}

export function selectOne(selector: string, root: Node): Element | null {
	return selectOneNode<Node, Element>(selector, root);
}
