import { Fexios } from 'fexios';
import { parseHtml, selectOne } from '#lib/wiki/html.ts';

new Fexios().get<string>('https://www.bh3.com/wallpapers').then(({ data }) => {
	const root = parseHtml(data);
	const img = selectOne('.paper-item > a', root)?.attribs.href;
	console.log(img);
});