import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import * as ts from 'typescript-ast/ast';
import { API } from 'typescript-ast/sync';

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
	if (ts.isStringLiteralLikeNode(node) || ts.isNumericLiteral(node)) {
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
	return ts.isIdentifier(name) || ts.isStringLiteralLikeNode(name) ? name.text : '';
}

function isReadObject(node: ts.ObjectLiteralExpression): boolean {
	return !node.properties.some((property) => ts.isPropertyAssignment(property)
		&& keyName(property.name) === 'action'
		&& (!ts.isStringLiteralLikeNode(property.initializer) || !['query', 'parse', 'expandtemplates'].includes(property.initializer.text)));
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

function acceptsDependency(title: string, allowOther: boolean): boolean {
	if (/[|{}[\]<>#\\\n\r]/u.test(title)) {
		return false;
	}
	const namedTitle = namedDependency.test(title) || allowOther && otherNamespace.test(title);
	const validNamedTitle = namedTitle && !title.endsWith(':');
	return validNamedTitle || allowOther && /^[1-9]\d*$/u.test(title);
}

type AcceptDependency = (value: string, allowOther?: boolean) => void;

function scanDependencyText(value: string, add: AcceptDependency): void {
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
}

function scanReadProperty(node: ts.PropertyAssignment, add: AcceptDependency, addId: (value: string) => void): void {
	if (!ts.isObjectLiteralExpression(node.parent) || !isReadObject(node.parent)) {
		return;
	}
	const key = keyName(node.name);
	if (readTitleKeys.has(key)) {
		literalValues(node.initializer, (value) => add(value, true));
	} else if (key === 'pageid' || key === 'pageids') {
		literalValues(node.initializer, addId);
	}
}

function scanDependencyVariable(node: ts.VariableDeclaration, add: AcceptDependency, addId: (value: string) => void): void {
	if (!node.initializer) {
		return;
	}
	const key = keyName(node.name);
	if (key === 'pageids') {
		literalValues(node.initializer, addId);
	} else if (key === 'MAINTENANCE_CATEGORIES') {
		literalValues(node.initializer, (name) => add(namedDependency.test(name) ? name : `Category:${name}`));
	}
}

/** A @wikiSite tag scopes dependencies inside a site-specific helper. */
export function scanBotDependencySource(source: ts.SourceFile, site?: 'zh' | 'cm'): string[] {
	const results = new Set<string>();
	const add = (value: string, allowOther = false) => {
		const title = normalizeDependency(value);
		if (acceptsDependency(title, allowOther)) {
			results.add(title);
		}
	};
	const addId = (value: string) => {
		if (/^[1-9]\d*$/u.test(value)) {
			add(value, true);
		}
	};

	const visit = (node: ts.Node): void => {
		if (site && ts.getJSDocTags(node).some(({ tagName, comment }) => tagName.text === 'wikiSite' && ts.getTextOfJSDocComment(comment) !== site)) {
			return;
		}
		if (ts.isStringLiteralLikeNode(node)) {
			scanDependencyText(node.text, add);
		} else if (ts.isRegularExpressionLiteral(node)) {
			for (const title of selectorPages(node.text)) {
				add(title);
			}
		} else if (ts.isTemplateExpression(node)) {
			scanDependencyText([node.head.text, ...node.templateSpans.map(({ literal }) => literal.text)].join('<expression>'), add);
		} else if (ts.isPropertyAssignment(node)) {
			scanReadProperty(node, add, addId);
		} else if (ts.isVariableDeclaration(node)) {
			scanDependencyVariable(node, add, addId);
		}
		node.forEachChild(visit);
	};
	visit(source);
	return [...results];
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
			if (['createAndLogin', 'login'].includes(name) && site && role && ts.isStringLiteralLikeNode(role)
				&& (!ts.isStringLiteralLikeNode(site) || site.text === 'zh')) {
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

interface DependencySourceDetails {
	roles: WarningRole[];
	references: string[];
	specifiers: string[];
}

function runtimeSpecifiers(source: ts.SourceFile): string[] {
	const specifiers: string[] = [];
	for (const statement of source.statements) {
		if (ts.isImportDeclaration(statement)) {
			if (statement.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword) {
				continue;
			}
		} else if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) {
			continue;
		}
		if (statement.moduleSpecifier && ts.isStringLiteralLikeNode(statement.moduleSpecifier)) {
			specifiers.push(statement.moduleSpecifier.text);
		}
	}
	return specifiers;
}

function createDependencyLoader(api: API) {
	// Cache only extracted information, not retained source-file leases.
	const parsed = new Map<string, DependencySourceDetails>();
	return (path: string): DependencySourceDetails => {
		let details = parsed.get(path);
		if (!details) {
			using lease = api.createSourceFile(path, readFileSync(path, 'utf8'));
			const { sourceFile: source } = lease;
			details = {
				roles: taskLoginRoles(source),
				references: scanBotDependencySource(source, 'zh'),
				specifiers: runtimeSpecifiers(source),
			};
			parsed.set(path, details);
		}
		return details;
	};
}

function dependencyImports(root: string, tasks: string, file: string, specifiers: readonly string[]): string[] {
	const shared = join(root, 'lib', 'wiki') + sep;
	const helpers = join(tasks, 'lib') + sep;
	return specifiers.map((specifier) => specifier.startsWith('#lib/') ? join(root, 'lib', specifier.slice('#lib/'.length))
		: specifier.startsWith('#moegirl/') ? join(tasks, specifier.slice('#moegirl/'.length))
			: specifier.startsWith('.') ? resolve(dirname(file), specifier) : '')
		.filter((target) => target.endsWith('.ts') && (target.startsWith(shared) || target.startsWith(helpers)));
}

function scanTaskDependencies(
	entryPath: string,
	load: (path: string) => DependencySourceDetails,
	excluded: (path: string) => boolean,
	imports: (file: string, specifiers: readonly string[]) => string[],
) {
	const seen = new Set<string>();
	const references = new Set<string>();
	const roles = new Set<WarningRole>();
	const visit = (file: string) => {
		if (seen.has(file) || excluded(file)) {
			return;
		}
		seen.add(file);
		const details = load(file);
		for (const role of details.roles) {
			roles.add(role);
		}
		for (const reference of details.references) {
			references.add(reference);
		}
		for (const target of imports(file, details.specifiers)) {
			visit(target);
		}
	};
	visit(entryPath);
	return { references, roles };
}

function* runnableTaskPaths(tasks: string, excluded: (path: string) => boolean): Generator<string> {
	for (const directory of [tasks, join(tasks, 'internal')]) {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const path = join(directory, entry.name);
			if (entry.isFile() && path.endsWith('.ts') && !excluded(path)) {
				yield path;
			}
		}
	}
}

/** Scan each runnable task and its helpers separately, so shared dependencies
 * are attributed to each of their callers, not to every Moegirl bot. */
export function scanMoegirlDependencyRoles(root: string, sourcePaths: readonly string[] = []): Map<string, Set<WarningRole>> {
	const tasks = join(root, 'tasks', 'moegirl');
	const excluded = (path: string) => sourcePaths.some((entry) => {
		const repoPath = relative(root, path).split(sep).join('/');
		return entry.endsWith('/') ? repoPath.startsWith(entry) : repoPath === entry;
	});
	using api = new API();
	const load = createDependencyLoader(api);
	const result = new Map<string, Set<WarningRole>>();
	for (const path of runnableTaskPaths(tasks, excluded)) {
		const { references, roles } = scanTaskDependencies(path, load, excluded, (file, specifiers) => dependencyImports(root, tasks, file, specifiers));
		if (!roles.size) {
			continue;
		}
		for (const reference of references) {
			const accounts = result.get(reference) ?? new Set<WarningRole>();
			for (const role of roles) {
				accounts.add(role);
			}
			result.set(reference, accounts);
		}
	}
	return result;
}
