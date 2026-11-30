import { load } from 'cheerio';
import { Fexios } from 'fexios';

new Fexios().get<string>('https://www.bh3.com/wallpapers').then(({ data }) => {
	const $ = load(data);
	const img = $('.paper-item > a').get(0)?.attribs.href;
	console.log(img);
});