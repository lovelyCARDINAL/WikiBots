import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const namedDependency = /^(?:Template|Module|Category):/u;
const otherNamespace = /^(?:MediaWiki|User(?: talk)?|Project|萌娘百科):/u;
const readTitleKeys = new Set(['titles', 'eititle', 'geititle', 'cmtitle', 'gcmtitle', 'bltitle', 'gbltitle']);

export function normalizeDependency(reference: string): string {
	return reference.replaceAll('_', ' ').trim()
		.replace(/^(?:Template|模板|T):\s*/iu, 'Template:')
		.replace(/^(?:Module|模块|模組):\s*/iu, 'Module:')
		.replace(/^(?:Category|分类|分類|Cat):\s*/iu, 'Category:')
		.replace(/^MediaWiki:\s*/iu, 'MediaWiki:')
		.replace(/^User:\s*/iu, 'User:')
		.replace(/^User talk:\s*/iu, 'User talk:')
		.replace(/(^|:)([a-z])/u, (_, prefix: string, initial: string) => prefix + initial.toUpperCase());
}

function literalValues(node: ts.Expression, accept: (value: string) => void): void {
	if (ts.isStringLiteralLike(node) || ts.isNumericLiteral(node)) {
		accept(node.text);
	} else if (ts.isArrayLiteralExpression(node)) {
		for (const element of node.elements) {
			literalValues(element, accept);
		}
	} else if (ts.isObjectLiteralExpression(node)) {
		for (const property of node.properties) {
			if (ts.isPropertyAssignment(property)) {
				literalValues(property.initializer, accept);
			}
		}
	}
}

function keyName(name: ts.Node): string {
	return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : '';
}

function isReadObject(node: ts.ObjectLiteralExpression): boolean {
	return !node.properties.some((property) => ts.isPropertyAssignment(property)
		&& keyName(property.name) === 'action'
		&& (!ts.isStringLiteralLike(property.initializer) || !['query', 'parse', 'expandtemplates'].includes(property.initializer.text)));
}

/** Expand only finite title patterns, not arbitrary search regular expressions. */
function expandTitlePattern(pattern: string): string[] {
	const matches = [pattern.replaceAll('\\/', '/')];
	for (let i = 0; i < matches.length; i++) {
		const group = /\(\?:([^()]*)\)(\?)?/u.exec(matches[i]);
		const chars = group ? undefined : /\[([^\]\\^-]{1,6})\]/u.exec(matches[i]);
		const match = group ?? chars;
		if (match) {
			const alternatives = group ? [...group[1].split('|'), ...group[2] ? [''] : []] : [...match[1]];
			matches.splice(i, 1, ...alternatives.map((choice) => matches[i].replace(match[0], () => choice)));
			i--;
			if (matches.length > 32) {
				return [];
			}
		}
	}
	return matches.filter((name) => !/[()^$*+?{}[\]|\\]/u.test(name));
}

function* selectorPages(value: string): Generator<string> {
	for (const [, title] of value.matchAll(/(?:template#|\bmodule=)((?:Template|Module):[^,()[\]#]+)/gu)) {
		yield title.trim();
	}
	for (const [, title] of value.matchAll(/hastemplate:\s*"([^"]+)"/gu)) {
		yield `Template:${title}`;
	}
	for (const [, pattern] of value.matchAll(/\/\^(Template:[^\n]+?)\$\/[a-z]*/gu)) {
		yield* expandTitlePattern(pattern);
	}
}

/** A @wikiSite tag scopes dependencies inside a site-specific helper. */
export function scanBotDependencySource(source: ts.SourceFile, site?: 'zh' | 'cm'): string[] {
	const results = new Set<string>();
	const add = (value: string, allowOther = false) => {
		const title = normalizeDependency(value);
		if (!/[|{}[\]<>#\\\n\r]/u.test(title)
			&& ((namedDependency.test(title) || allowOther && otherNamespace.test(title)) && !title.endsWith(':')
				|| allowOther && /^[1-9]\d*$/u.test(title))) {
			results.add(title);
		}
	};
	const addId = (value: string) => {
		if (/^[1-9]\d*$/u.test(value)) {
			add(value, true);
		}
	};
	const scanText = (value: string) => {
		add(value);
		for (const title of selectorPages(value)) {
			add(title);
		}
		for (const [, module] of value.matchAll(/\{\{\s*#invoke:\s*([^|{}\r\n]+)\s*\|/giu)) {
			add(`Module:${module}`);
		}
		for (const [, name] of value.matchAll(/\{\{\s*(?:subst:)?([^|{}#<>\n]+?)\s*(?=[|}])/giu)) {
			add(name.includes(':') ? name : `Template:${name}`, true);
		}
	};

	const visit = (node: ts.Node): void => {
		if (site && ts.getJSDocTags(node).some(({ tagName, comment }) => tagName.text === 'wikiSite' && comment !== site)) {
			return;
		}
		if (ts.isStringLiteralLike(node)) {
			scanText(node.text);
		} else if (ts.isRegularExpressionLiteral(node)) {
			for (const title of selectorPages(node.text)) {
				add(title);
			}
		} else if (ts.isTemplateExpression(node)) {
			scanText([node.head.text, ...node.templateSpans.map(({ literal }) => literal.text)].join('<expression>'));
		} else if (ts.isPropertyAssignment(node) && ts.isObjectLiteralExpression(node.parent) && isReadObject(node.parent)) {
			const key = keyName(node.name);
			if (readTitleKeys.has(key)) {
				literalValues(node.initializer, (value) => add(value, true));
			} else if (key === 'pageid' || key === 'pageids') {
				literalValues(node.initializer, addId);
			}
		} else if (ts.isVariableDeclaration(node) && node.initializer) {
			const key = keyName(node.name);
			if (key === 'pageids') {
				literalValues(node.initializer, addId);
			} else if (key === 'MAINTENANCE_CATEGORIES') {
				literalValues(node.initializer, (name) => add(namedDependency.test(name) ? name : `Category:${name}`));
			}
		}
		node.forEachChild(visit);
	};
	visit(source);
	return [...results];
}

export function scanMoegirlDependencies(root: string, sourcePaths: readonly string[] = []): string[] {
	const excluded = (path: string) => {
		const repoPath = relative(root, path).split(sep).join('/');
		return sourcePaths.some((entry) => entry.endsWith('/') ? `${repoPath}/`.startsWith(entry) : repoPath === entry);
	};
	const tasks = join(root, 'tasks', 'moegirl');
	const shared = join(root, 'lib', 'wiki') + sep;
	const seen = new Set<string>();
	const result = new Set<string>();
	const scanFile = (path: string) => {
		if (seen.has(path) || !path.endsWith('.ts') || excluded(path)) {
			return;
		}
		seen.add(path);
		const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
		for (const dependency of scanBotDependencySource(source)) {
			result.add(dependency);
		}
		for (const statement of source.statements) {
			if ((ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly || ts.isExportDeclaration(statement) && !statement.isTypeOnly)
				&& statement.moduleSpecifier && ts.isStringLiteralLike(statement.moduleSpecifier)) {
				const { text } = statement.moduleSpecifier;
				const target = text.startsWith('#lib/') ? join(root, 'lib', text.slice(5))
					: text.startsWith('.') ? resolve(dirname(path), text) : '';
				if (target.startsWith(shared)) {
					scanFile(target);
				}
			}
		}
	};
	const scanDirectory = (directory: string) => {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (entry.isDirectory() && !excluded(path)) {
				scanDirectory(path);
			} else if (entry.isFile()) {
				scanFile(path);
			}
		}
	};
	scanDirectory(tasks);
	return [...result].sort();
}

export const warningRoles = ['bot', 'abot', 'ibot', 'sbot'] as const;
export type WarningRole = typeof warningRoles[number];

function taskLoginRoles(source: ts.SourceFile): WarningRole[] {
	const roles = new Set<WarningRole>();
	const add = (name: string) => {
		const role = warningRoles.find((entry) => entry === name);
		if (role) {
			roles.add(role);
		}
	};
	const visit = (node: ts.Node): void => {
		if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
			const [site, role] = node.arguments;
			const { text: name } = node.expression;
			if (['createAndLogin', 'login'].includes(name) && site && role && ts.isStringLiteralLike(role)
				&& (!ts.isStringLiteralLike(site) || site.text === 'zh')) {
				add(role.text);
			} else if (['clientLogin', 'loginWithBotPassword'].includes(name) && role) {
				const match = /\.sites\.(?:zh|cm)\.(bot|abot|ibot|sbot)\.(?:account|name)$/u.exec(role.getText(source));
				if (match) {
					add(match[1]);
				}
			}
		}
		node.forEachChild(visit);
	};
	visit(source);
	return [...roles];
}

/** Scan each runnable task and its helpers separately, so shared dependencies
 * are attributed to each of their callers, not to every Moegirl bot. */
export function scanMoegirlDependencyRoles(root: string, sourcePaths: readonly string[] = []): Map<string, Set<WarningRole>> {
	const tasks = join(root, 'tasks', 'moegirl');
	const shared = join(root, 'lib', 'wiki') + sep;
	const excluded = (path: string) => sourcePaths.some((entry) => {
		const repoPath = relative(root, path).split(sep).join('/');
		return entry.endsWith('/') ? repoPath.startsWith(entry) : repoPath === entry;
	});
	const parsed = new Map<string, ts.SourceFile>();
	const load = (path: string) => {
		let source = parsed.get(path);
		if (!source) {
			source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
			parsed.set(path, source);
		}
		return source;
	};
	const result = new Map<string, Set<WarningRole>>();
	for (const directory of [tasks, join(tasks, 'internal')]) {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (!entry.isFile() || !path.endsWith('.ts') || excluded(path)) {
				continue;
			}
			const seen = new Set<string>();
			const references = new Set<string>();
			const roles = new Set<WarningRole>();
			const visit = (file: string) => {
				if (seen.has(file) || excluded(file)) {
					return;
				}
				seen.add(file);
				const source = load(file);
				for (const role of taskLoginRoles(source)) {
					roles.add(role);
				}
				for (const reference of scanBotDependencySource(source, 'zh')) {
					references.add(reference);
				}
				for (const statement of source.statements) {
					if ((ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly
						|| ts.isExportDeclaration(statement) && !statement.isTypeOnly)
						&& statement.moduleSpecifier && ts.isStringLiteralLike(statement.moduleSpecifier)) {
						const specifier = statement.moduleSpecifier.text;
						const target = specifier.startsWith('#lib/') ? join(root, 'lib', specifier.slice(5))
							: specifier.startsWith('.') ? resolve(dirname(file), specifier) : '';
						if (target.endsWith('.ts') && (target.startsWith(shared) || target.startsWith(join(tasks, 'lib') + sep))) {
							visit(target);
						}
					}
				}
			};
			visit(path);
			for (const reference of references) {
				if (roles.size) {
					const accounts = result.get(reference) ?? new Set<WarningRole>();
					for (const role of roles) {
						accounts.add(role);
					}
					result.set(reference, accounts);
				}
			}
		}
	}
	return result;
}
