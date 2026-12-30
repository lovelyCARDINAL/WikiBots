import { createHash } from 'node:crypto';

export const archiveLimit = 750;
const mainLimit = 200;
export const retentionMs = 10 * 24 * 60 * 60 * 1000;
const mainMarker = /^<!-- FileInfo first row: (\d+) -->\n/;
const archiveMarker = /\n<!-- FileInfo archived: (\d+) (\d+) ([a-f0-9]{64}) -->$/;
const rowStart = '\n|-\n';

export function readFileInfoMain(source: string) {
	if (!source.trim()) {
		return { first: null, header: '', rows: [] };
	}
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

type FileInfoMain = ReturnType<typeof readFileInfoMain>;

function rowKey(row: string) {
	let separators = 0;
	for (const match of row.matchAll(/<nowiki>[\s\S]*?<\/nowiki>|\|\|/gi)) {
		if (match[0] === '||' && ++separators === 4) {
			return row.slice(0, match.index).trimEnd();
		}
	}
	return row;
}

export function cutoffRows(current: FileInfoMain, historical: FileInfoMain) {
	const { first } = current;
	const { first: oldFirst } = historical;
	const rows = current.rows.map(rowKey);
	const older = historical.rows.map(rowKey);
	if (first !== null && oldFirst !== null) {
		if (first < oldFirst) {
			throw new Error('FileInfo row numbering moved backward');
		}
		const skipped = first - oldFirst;
		const overlap = older.slice(skipped);
		if (!overlap.every((row, i) => rows[i] === row)) {
			throw new Error('FileInfo rows changed since the 10-day cutoff');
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
	return undefined;
}

export async function resolveCutoffRows(
	current: FileInfoMain,
	historical: FileInfoMain,
	recent: AsyncIterable<FileInfoMain>,
) {
	const direct = cutoffRows(current, historical);
	if (direct !== undefined) {
		return direct;
	}
	// Look for a confirmed reset or for a numbered snapshot that still overlaps the old table.
	for await (const snapshot of recent) {
		if (!snapshot.rows.length) {
			return 0;
		}
		if (current.first !== null && snapshot.first !== null && snapshot.first <= current.first) {
			const expired = cutoffRows(snapshot, historical);
			if (expired !== undefined) {
				const count = cutoffRows(current, { ...snapshot, rows: snapshot.rows.slice(0, expired) });
				if (count !== undefined) {
					return count;
				}
			}
		}
	}
	throw new Error('Cannot match legacy FileInfo rows to the 10-day cutoff');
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
	const completeTable = table.endsWith('\n|}') && numbers.length > 0 && numbers.length <= archiveLimit;
	const sequential = numbers.every((n, i) => n === numbers[0] + i);
	const matchingRows = numbers.length === [...table.matchAll(/^\|- *$/gm)].length;
	if (!completeTable || !sequential || !matchingRows) {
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
