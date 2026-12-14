import type { MwApiParams } from 'wiki-saikou';

export interface Protection {
	type: string;
	level: string;
	expiry: string;
	source?: string;
	cascade?: boolean;
}

export function protectionUpdate(current: Protection[], levels: Record<string, string>): MwApiParams | undefined {
	const direct = current.filter((rule) => !rule.source);
	if (Object.entries(levels).every(([type, level]) => direct.some((rule) => rule.type === type
		&& rule.level === level && ['infinity', 'infinite'].includes(rule.expiry)))) {
		return;
	}
	const rules = [...direct.filter((rule) => !Object.hasOwn(levels, rule.type)),
		...Object.entries(levels).map(([type, level]) => ({ type, level, expiry: 'infinite' }))];
	return {
		protections: rules.map(({ type, level }) => `${type}=${level}`).join('|'),
		expiry: rules.map(({ expiry }) => expiry).join('|'),
		...direct.some((rule) => rule.cascade) ? { cascade: true } : {},
	};
}
