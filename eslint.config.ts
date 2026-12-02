import { builtinModules } from 'node:module';
import js from '@eslint/js';
import json from '@eslint/json';
import markdown from '@eslint/markdown';
import type { Linter } from 'eslint';
import importPlugin, { flatConfigs as importFlatConfigs } from 'eslint-plugin-import-x';
import { configs } from 'eslint-plugin-yml';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const config: Linter.Config[] = [
	{
		ignores: ['node_modules/', 'tasks/*/local/'],
	},
	{
		files: ['**/*.{js,ts}'],
		languageOptions: {
			sourceType: 'module',
			globals: {
				...globals.browser,
				...globals.node,
			},
			parser: tseslint.parser,
			parserOptions: {
				ecmaVersion: 'latest',
				sourceType: 'module',
			},
		},
		plugins: {
			'import-x': importPlugin,
			'@typescript-eslint': tseslint.plugin,
		},
		rules: {
			...js.configs.recommended.rules,
			...importFlatConfigs.recommended.rules,
			'logical-assignment-operators': 'error',
			'no-new-func': 'error',
			'no-new-object': 'error',
			'no-new-wrappers': 'error',
			'no-var': 'error',
			'prefer-const': 'error',
			'no-extra-parens': 'error',
			'no-misleading-character-class': 'error',
			'no-template-curly-in-string': 'error',
			'require-atomic-updates': 'error',
			curly: ['error', 'all'],
			indent: ['error', 'tab', { SwitchCase: 1 }],
			'linebreak-style': [0, 'unix'],
			semi: ['error', 'always'],
			'no-console': 0,
			'no-unused-vars': ['warn', { varsIgnorePattern: '^_' }],
			'no-redeclare': 'warn',
			'no-unreachable': 'warn',
			'no-inner-declarations': 0,
			'comma-dangle': ['warn', 'always-multiline'],
			eqeqeq: 'error',
			'dot-notation': 'error',
			'no-else-return': 'error',
			'no-extra-bind': 'error',
			'no-labels': 'error',
			'no-floating-decimal': 'error',
			'no-lone-blocks': 'error',
			'no-loop-func': 'error',
			'no-magic-numbers': 'off',
			'no-multi-spaces': 'error',
			'no-param-reassign': 'error',
			strict: ['error', 'global'],
			quotes: ['warn', 'single', { avoidEscape: true }],
			'quote-props': ['warn', 'as-needed', { keywords: true, unnecessary: true, numbers: false }],
			'no-empty': ['error', { allowEmptyCatch: true }],
			'arrow-spacing': ['error', { before: true, after: true }],
			'prefer-arrow-callback': 'error',
			'prefer-spread': 'error',
			'prefer-template': 'error',
			'prefer-rest-params': 'error',
			'prefer-exponentiation-operator': 'error',
			'require-await': 'error',
			'arrow-parens': 'error',
			'no-use-before-define': 'error',
			'no-multiple-empty-lines': ['warn', { max: 1, maxEOF: 1 }],
			'prefer-destructuring': [
				'warn',
				{
					VariableDeclarator: { object: true, array: false },
					AssignmentExpression: { object: true, array: false },
				},
				{ enforceForRenamedProperties: false },
			],
			'space-infix-ops': 'warn',
			'object-curly-spacing': ['warn', 'always'],
			'array-bracket-spacing': ['warn', 'never', { singleValue: false, objectsInArrays: false, arraysInArrays: true }],
			'comma-spacing': ['warn', { before: false, after: true }],
			'key-spacing': ['warn', { beforeColon: false, afterColon: true }],
			'space-in-parens': ['warn', 'never'],
			'implicit-arrow-linebreak': ['warn', 'beside'],
			'function-call-argument-newline': ['warn', 'consistent'],
			'no-extra-semi': 'error',
			'padding-line-between-statements': [
				'warn',
				{ blankLine: 'always', prev: 'import', next: '*' },
				{ blankLine: 'never', prev: 'import', next: 'import' },
			],
			'import-x/first': 'warn',
			'import-x/no-unresolved': [
				'error',
				{ ignore: ['^#'] }, // ignore Node subpath imports
			],
			'import-x/order': [
				'warn',
				{
					groups: ['builtin', 'external', 'internal', 'parent', 'sibling', 'index'],
					alphabetize: { order: 'asc', caseInsensitive: false },
				},
			],
			'no-restricted-imports': [
				'error',
				{
					paths: builtinModules
						.filter((name) => !name.startsWith('node:'))
						.map((name) => ({
							name,
							message: `Use "node:${name}" instead of "${name}".`,
						})),
				},
			],
		},
	},
	{
		files: ['**/*.ts'],
		rules: {
			...tseslint.configs.recommended[2]?.rules,
			'no-unused-vars': 'off',
			'@typescript-eslint/no-unused-vars': ['warn', { varsIgnorePattern: '^_' }],
			'no-use-before-define': 'off',
			'@typescript-eslint/no-use-before-define': 'error',
			'no-redeclare': 'off',
			'@typescript-eslint/no-redeclare': 'warn',
		},
	},
	{
		files: ['**/*.json'],
		language: 'json/json',
		ignores: ['package-lock.json'],
		...json.configs.recommended,
	},
	{
		// wikiparser-node configs map the main namespace with an empty string key ("": 0) in nsid.
		files: ['lib/config/parser/qiuwen.json', 'lib/config/parser/bwiki/*.json'],
		language: 'json/json',
		rules: {
			'json/no-empty-keys': 'off',
		},
	},
	{
		files: ['**/*.md'],
		language: 'markdown/gfm',
		plugins: { markdown },
		rules: {
			...markdown.configs.recommended[0].rules,
			'markdown/heading-increment': 'off',
		},
	},
	{
		files: ['**/*.{yml,yaml}'],
		language: 'yml/yaml',
		plugins: {
			...configs['flat/standard'][0].plugins,
		},
		rules: {
			...configs['flat/standard'][1].rules,
			...configs['flat/standard'][2].rules,
			...configs['flat/prettier'][2].rules,
			'yml/no-empty-mapping-value': 'off',
			'yml/plain-scalar': 'off',
		},
	},
];

export default config;
