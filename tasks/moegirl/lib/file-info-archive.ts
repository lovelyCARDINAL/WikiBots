import { createHash } from 'node:crypto';

export const archiveLimit = 750;
const mainLimit = 500;
export const retentionMs = 14 * 24 * 60 * 60 * 1000;
const mainMarker = /^<!-- FileInfo first row: (\d+) -->\n/;
const archiveMarker = /\n<!-- FileInfo archived: (\d+) (\d+) ([a-f0-9]{64}) -->$/;
const rowStart = '\n|-\n';

export function readFileInfoMain(source: string) {
	const first = Number(mainMarker.exec(source)?.[1]) || null;
	const body = source.replace(mainMarker, '').trimEnd().replace(/\n\|\}$/, '');
	const [header, ...rows] = body.split(/\n\|- *\n(?=\|\{\{user\|)/);
	if (!header.includes('\n{| ') || !/\n! *备注$/.test(header) ||
		!rows.length && body.includes(rowStart)) {
		throw new Error('Unexpected FileInfo main table');
	}
	return { first, header, rows: rows.map((row) => row.trimEnd()) };
}

export function renderFileInfoMain(header: string, first: number, rows: string[], archives?: number[]) {
	const links = archives && archives.length
		? `<!-- FileInfo archive links -->\n${ 
			archives.map((n) => `[[/存档${n}|存档${n}]]`).join(' · ') 
		}\n<!-- /FileInfo archive links -->\n\n`
		: '';
	const updatedHeader = archives
		? header.replace(/<!-- FileInfo archive links -->\n[^\n]*\n<!-- \/FileInfo archive links -->\n\n/, '')
			.replace(/(?=\{\| )/, links)
		: header;
	// The existing file-info writer appends rows to the end of the open table.
	return `<!-- FileInfo first row: ${first} -->\n${updatedHeader}${ rows.map((row) => rowStart + row).join('')}`;
}

export function cutoffRows(current: ReturnType<typeof readFileInfoMain>, historical: ReturnType<typeof readFileInfoMain>) {
	const { rows, first } = current;
	const { rows: older, first: oldFirst } = historical;
	if (first !== null && oldFirst !== null) {
		if (first < oldFirst) {
			throw new Error('FileInfo row numbering moved backward');
		}
		const skipped = first - oldFirst;
		const overlap = older.slice(skipped);
		if (!overlap.every((row, i) => rows[i] === row)) {
			throw new Error('FileInfo rows changed since the 14-day cutoff');
		}
		return overlap.length;
	}
	if (!older.length || !rows.length) {
		return 0;
	}
	// Before the first archive run, rows have no durable numbers or dates.
	// Match the old revision's surviving suffix against the current prefix.
	for (let n = Math.min(rows.length, older.length); n > 0; n--) {
		if (older.slice(-n).every((row, i) => rows[i] === row)) {
			return n;
		}
	}
	throw new Error('Cannot match legacy FileInfo rows to the 14-day cutoff');
}

export function archiveRowCount(total: number, expired: number) {
	return Math.max(0, expired, total - mainLimit);
}

export function hashFileInfoRows(rows: string[]) {
	return createHash('sha256').update(JSON.stringify(rows)).digest('hex');
}

export function readFileInfoArchive(source: string) {
	const body = source.trimEnd();
	const marker = archiveMarker.exec(body);
	const table = body.replace(archiveMarker, '').trimEnd();
	const numbers = [...table.matchAll(/^\|- *\n\| *(\d+)(?: *$| *\|\|(?= *\{\{user\|))/gm)]
		.map((match) => Number(match[1]));
	if (!table.endsWith('\n|}') || !numbers.length || numbers.length > archiveLimit ||
		!numbers.every((n, i) => n === numbers[0] + i) ||
		numbers.length !== [...table.matchAll(/^\|- *$/gm)].length) {
		throw new Error('Unexpected FileInfo archive table');
	}
	return {
		body: table.slice(0, -3).trimEnd(),
		count: numbers.length,
		last: numbers.at(-1)!,
		checkpoint: marker ? { first: Number(marker[1]), count: Number(marker[2]), hash: marker[3] } : null,
	};
}

const archiveHeader = '{{mbox|text= 这是[[User:星海子/Bot#fileInfo|文件上传信息检测]]机器人运行记录存档}}\n\n' +
	'{| class="wikitable sortable" width="100%" style="word-break:break-all"\n!序号\n!用户\n!文件名\n!类型\n!内容\n!备注';

export function appendFileInfoArchive(body: string | undefined, first: number, rows: string[], start: number, end: number) {
	const entries = rows.slice(start, end).map((row, i) => `${rowStart }|${first + start + i}\n${ row}`).join('');
	return `${(body ?? archiveHeader) + entries 
	}\n|}\n<!-- FileInfo archived: ${first} ${end} ${hashFileInfoRows(rows.slice(0, end))} -->`;
}

export function alreadyArchived(archive: ReturnType<typeof readFileInfoArchive> | undefined, first: number, rows: string[], count: number) {
	if (!archive || archive.last < first) {
		return 0;
	}
	const { checkpoint } = archive;
	if (!checkpoint || checkpoint.first !== first || checkpoint.count > count ||
		archive.last !== first + checkpoint.count - 1 ||
		checkpoint.hash !== hashFileInfoRows(rows.slice(0, checkpoint.count))) {
		throw new Error('FileInfo archive checkpoint does not match the main page');
	}
	return checkpoint.count;
}
