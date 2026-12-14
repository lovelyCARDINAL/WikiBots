const zhMarker = "#'''''机器人识别处，请勿修改本行。'''''";
const commonsMarker = "#'''''以下内容由机器人同步自[[zhmoe:MediaWiki:Titleblacklist]]，请勿修改本行和下文。'''''";

function splitAtMarker(content: string, marker: string, site: string): [string, string] {
	const lines = content.split('\n');
	const matches = lines.flatMap((line, i) => line.trim() === marker ? [i] : []);
	if (matches.length !== 1) {
		throw new Error('Expected exactly one Titleblacklist sync marker on ' + site);
	}
	const boundary = matches[0] + 1;
	const global = lines.slice(boundary);
	const globalLines = global.map((line) => line.trim());
	const usernames = globalLines.indexOf('#{{color|red|GLOBAL USERNAMEBLACKLIST}}');
	const titles = globalLines.indexOf('#{{color|red|GLOBAL TITLEBLACKLIST}}');
	if (usernames < 0 || titles <= usernames || !globalLines.some((line) => line && !line.startsWith('#'))) {
		throw new Error('Missing Titleblacklist global sections on ' + site);
	}
	return [lines.slice(0, boundary).join('\n') + '\n', global.join('\n')];
}

export function buildTitleblacklistSync(source: string, target: string): string {
	const [, global] = splitAtMarker(source, zhMarker, 'zh');
	const [local] = splitAtMarker(target, commonsMarker, 'cm');
	return local + global;
}
