import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const stylesheet = /\.(?:css|s[ac]ss|less)$/;

/** Exclude tests and docs; include the tracked inputs to the production builder for this artifact. */
export async function interfaceArtifactSourcePaths(repo: string, title: string, pkg: string): Promise<string[]> {
	if (!/^packages\/[\w.-]+$/.test(pkg) || !/\.(?:js|css)$/.test(title)) {
		return [];
	}
	const css = title.endsWith('.css');
	const { stdout } = await run('git', ['--literal-pathspecs', 'ls-files', '-z', '--', pkg], { cwd: repo });
	const files = stdout.split('\0').filter(Boolean);
	const separateCss = files.includes(`${pkg}/scripts/build-css.js`);
	return files.filter((file) => {
		const relative = file.slice(pkg.length + 1);
		if (css && separateCss) {
			return relative === 'scripts/build-css.js' || relative.startsWith('src/css/') && stylesheet.test(relative);
		}
		if (relative === 'scripts/build.js' || relative === 'scripts/vueSfcPlugin.js' || !css && relative === 'rollup.config.js') {
			return true;
		}
		if (!relative.startsWith('src/') || /(?:^|\/)(?:tests?|__tests__|__mocks__)(?:\/|\.)|\.(?:test|spec)\.|\.d\.ts$/.test(relative)) {
			return false;
		}
		return css ? stylesheet.test(relative) || relative.endsWith('.vue') : !separateCss || !stylesheet.test(relative);
	});
}
