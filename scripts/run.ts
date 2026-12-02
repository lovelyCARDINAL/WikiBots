import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

function printUsage(): void {
	console.log('Usage: npm run bot -- [<site>:]<task> [-- <task-args...>]');
	console.log('Examples:');
	console.log('  npm run bot -- clean/purge                  (defaults to moegirl)');
	console.log('  npm run bot -- report/language-conversion   (resolves index.ts)');
	console.log('  npm run bot -- bwiki:valorant/userpageDelete');
}

function resolveTaskPath(target: string): string {
	const match = /^([a-z0-9-]+):(.+)$/.exec(target);
	const site = match ? match[1] : 'moegirl';
	const rawTask = match ? match[2] : target;
	const task = rawTask.replace(/^\.\//, '');

	const baseDir = path.join('tasks', site);
	const candidates = task.endsWith('.ts')
		? [path.join(baseDir, task)]
		: [
			path.join(baseDir, `${task}.ts`),
			path.join(baseDir, task, 'index.ts'),
		];

	for (const candidate of candidates) {
		if (existsSync(candidate)) {
			return candidate;
		}
	}

	throw new Error(`Task not found for "${target}". Checked:\n  ${candidates.join('\n  ')}`);
}

const [target, ...taskArgs] = process.argv.slice(2);

if (!target || target === '--help' || target === '-h') {
	printUsage();
	process.exit(target ? 0 : 1);
}

let scriptPath: string;
try {
	scriptPath = resolveTaskPath(target);
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
}

const taskArguments = taskArgs[0] === '--' ? taskArgs.slice(1) : taskArgs;
const result = spawnSync(
	process.execPath,
	[
		'--import',
		'./lib/runtime/colorConsole.ts',
		'--tls-cipher-list=DEFAULT@SECLEVEL=1',
		scriptPath,
		...taskArguments,
	],
	{ stdio: 'inherit' },
);

if (result.error) {
	console.error(result.error.message);
	process.exit(1);
}

process.exit(result.status ?? 1);
