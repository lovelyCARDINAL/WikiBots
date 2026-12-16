import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const git = promisify(execFile);
const ghiaRepo = 'MoegirlPediaInterfaceCodes';
const dbotTruncationMarker = '[...&#93;';

export interface InterfaceCommit {
	sha: string;
	subject: string;
	author: string;
	coAuthors: string[];
	body?: string;
	dbotBody?: string;
}

export function parseInterfaceMailmap(text: string): Map<string, string> {
	const entries = new Map<string, string>();
	for (const line of text.split(/\r?\n/)) {
		const match = /^\s*([^<>#]+?)\s*<([^<>\s]+)>\s*(?:#.*)?$/.exec(line);
		if (match) {
			entries.set(match[2].toLowerCase(), match[1].trim());
		}
	}
	return entries;
}

function cleanWikiText(value: string): string {
	return value.replace(/[\w.!#$%&*+/=?^_{}~-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]')
		.replace(/[\r\n\s]+/g, ' ').trim();
}

function escapeWikiCharacter(char: string): string {
	return /[&<>[\]{}|'=~]/.test(char) ? `&#${char.codePointAt(0)};` : char;
}

function wikiText(value: string, limit = 180): string {
	let text = '';
	for (const char of cleanWikiText(value)) {
		const escaped = escapeWikiCharacter(char);
		if (Buffer.byteLength(text + escaped) > limit) {
			return `${text}…`;
		}
		text += escaped;
	}
	return text;
}

function formatDbotCommitSubject(value: string): string {
	// dbot keeps exactly 73 title characters, including a trailing space at the cut.
	const chars = Array.from(cleanWikiText(value));
	const subject = chars.slice(0, 73).map(escapeWikiCharacter).join('');
	return chars.length > 73 ? `${subject}&#91;...&#93;` : subject;
}

function wikiCommitBody(value: string): string {
	const chars = Array.from(cleanWikiText(value));
	const body = chars.slice(0, 500).map(escapeWikiCharacter).join('');
	// Match dbot's body preview without counting wikitext entities as multiple characters.
	return chars.length > 500 ? `${body}${dbotTruncationMarker}` : body;
}

// dbot preserves commit-message line breaks and trailers in its nowiki body.
// Its mail-icon substitution applies to ordinary addresses as well as bot trailers.
export function formatDbotCommitBody(value: string): string {
	const body = value.trim()
		.replace(/\r\n?|\n/g, '↩')
		.replaceAll("'", '✌')
		.replaceAll('@', '📧')
		// A commit message must not close the surrounding nowiki or an outer
		// widget wrapper; retain the text with non-markup angle brackets.
		.replace(/<\/?(?:nowiki|noinclude|includeonly|onlyinclude|script|style)\b[^>]*>/gi, (tag) => tag.replaceAll('<', '＜').replaceAll('>', '＞'));
	const chars = Array.from(body);
	return chars.length > 500 ? `${chars.slice(0, 500).join('')}${dbotTruncationMarker}` : body;
}

function mappedInterfaceAuthor(map: ReadonlyMap<string, string>, email: string): string | undefined {
	const wiki = map.get(email.toLowerCase());
	if (wiki && !/[@[\]{}<>|\r\n#]/.test(wiki) && Buffer.byteLength(wiki) <= 95) {
		return `[[U:${wiki}]]`;
	}
}

function githubBotLogin(name: string, email: string): string | undefined {
	// A display name ending in [bot] alone should not bypass the mailmap check.
	const login = /^(?:[0-9]+\+)?([a-z0-9][a-z0-9-]*\[bot\])@users\.noreply\.github\.com$/i.exec(email)?.[1];
	return login && login.toLowerCase() === name.toLowerCase() ? login : undefined;
}

function formatCoAuthor(map: ReadonlyMap<string, string>, name: string, email: string): string {
	const mapped = mappedInterfaceAuthor(map, email);
	const knownBot = /^[\w-]+\[bot\]$/.test(name);
	return mapped ?? `GH:${knownBot ? name : wikiText(name, 85)}`;
}

export function interfaceCommitFromGit(raw: string, map: ReadonlyMap<string, string>): InterfaceCommit | undefined {
	const [sha, author, email, subject, rawBody = '', trailers = ''] = raw.split('\0');
	if (!/^[a-f0-9]{40}$/.test(sha ?? '') || !author || !email || !subject) {
		return;
	}
	const by = mappedInterfaceAuthor(map, email) ?? githubBotLogin(author, email);
	if (!by) {
		throw new Error(`界管库提交 ${sha.slice(0, 12)} 的主作者未在 .mailmap 中找到可用的萌百用户名`);
	}
	const coAuthors = trailers.split(/\r?\n/).flatMap((line) => {
		const match = /^([^<>]+)\s+<([^<>]+)>\s*$/.exec(line);
		return match ? [formatCoAuthor(map, match[1].trim(), match[2].trim())] : [];
	});
	const body = wikiCommitBody(rawBody.split(/\r?\n/).filter((line) => !/^co-authored-by\s*:/i.test(line)).join('\n').trim().replaceAll('\n', '↩'));
	return { sha, subject: formatDbotCommitSubject(subject), author: by, coAuthors: [...new Set(coAuthors)].filter((name) => name !== by), body, dbotBody: formatDbotCommitBody(rawBody) };
}

export async function createInterfaceCommitReader(repo: string, snapshot: string) {
	if (!/^[a-f0-9]{40}$/.test(snapshot)) {
		throw new Error('界管库提交 SHA 无效');
	}
	const mailmap = parseInterfaceMailmap(await readFile(path.join(repo, '.mailmap'), 'utf8'));
	const cache = new Map<string, Promise<InterfaceCommit | undefined>>();
	return (files: readonly string[] = [], revision = snapshot) => {
		if (!/^[a-f0-9]{40}$/.test(revision)) {
			throw new Error('界管库提交 SHA 无效');
		}
		const ordered = [...new Set(files)].sort();
		const key = JSON.stringify([revision, ...ordered]);
		let pending = cache.get(key);
		if (!pending) {
			pending = git('git', ['--literal-pathspecs', 'log', '-1', '--format=%H%x00%an%x00%ae%x00%s%x00%b%x00%(trailers:key=Co-authored-by,valueonly)', revision, '--', ...ordered], { cwd: repo })
				.then(({ stdout }) => interfaceCommitFromGit(stdout, mailmap));
			cache.set(key, pending);
		}
		return pending;
	};
}

export function interfaceCommitLink(commit: InterfaceCommit, spaced = false): string {
	return `[[GHIA:${spaced ? ' ' : ''}${ghiaRepo}/commit/${commit.sha}|${commit.sha.slice(0, 8)}${commit.subject ? ` - ${commit.subject}` : ''}]]`;
}

export function formatInterfaceConfigurationSummary(commits: readonly InterfaceCommit[]): string {
	const base = '配置变动，请查看页面页顶说明';
	const authors = [...new Set(commits.flatMap(({ author, coAuthors }) => [author, ...coAuthors]))];
	const summary = `${base}（由 ${authors.join('、')} 作出）`;
	return authors.length && Buffer.byteLength(summary) <= 500 ? summary : base;
}

export function formatInterfaceEditSummary(commit: InterfaceCommit, retirement = false): string {
	const prefix = retirement ? '标记为待删除：' : '代码变动：';
	const label = `${prefix}${interfaceCommitLink(commit, true)}`;
	if (!commit.subject) {
		return label;
	}
	const by = ` by ${commit.author}`;
	// Keep a valid link and author even if unusual titles expand past MediaWiki's byte limit.
	const base = Buffer.byteLength(label + by) <= 500
		? label + by
		: `${prefix}${interfaceCommitLink({ ...commit, subject: '' }, true)}${by}`;
	const co = `, co-authored-by: ${commit.coAuthors.join(',')}`;
	return commit.coAuthors.length && Buffer.byteLength(base + co) <= 500 ? base + co : base;
}
