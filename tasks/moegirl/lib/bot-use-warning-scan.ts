import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import ts from 'typescript';

const namedDependency = /^(?:Template|Module|Category):/u;
const otherNamespace = /^(?:MediaWiki|User(?: talk)?|Project|萌娘百科):/u;
const readTitleKeys = new Set(['titles', 'eititle', 'geititle', 'cmtitle', 'gcmtitle', 'bltitle', 'gbltitle']);
const scanFiles = new Set(['bot-use-warning.ts', 'bot-use-warning-scan.ts', 'report-bot-use-warning.ts']);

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

export function isExcludedDependencyType(reference: string): boolean {
	return /^(?:User(?: talk)?):.+\/.+\.json$/iu.test(reference)
		|| /^(?:萌娘百科|Project):.*(?:报告|数据统计|疑似不当文件名数据|受损文件详细信息|可能存在语法错误的条目)/u.test(reference);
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

export function scanBotDependencySource(source: ts.SourceFile): string[] {
	const results = new Set<string>();
	const add = (value: string, allowOther = false) => {
		const title = normalizeDependency(value);
		if (!isExcludedDependencyType(title) && !/[|{}[\]<>#\\\n\r]/u.test(title)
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
			if (name !== '=' && name !== 'FULLPAGENAME') {
				add(name.includes(':') ? name : `Template:${name}`, true);
			}
		}
	};

	const visit = (node: ts.Node): void => {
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

export function scanMoegirlDependencies(root: string): string[] {
	const tasks = join(root, 'tasks', 'moegirl');
	const shared = join(root, 'lib', 'wiki') + sep;
	const seen = new Set<string>();
	const result = new Set<string>();
	const scanFile = (path: string) => {
		if (seen.has(path) || !path.endsWith('.ts')) {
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
			if (entry.isDirectory() && entry.name !== 'draft') {
				scanDirectory(path);
			} else if (entry.isFile() && !scanFiles.has(entry.name)) {
				scanFile(path);
			}
		}
	};
	scanDirectory(tasks);
	return [...result].sort();
}
