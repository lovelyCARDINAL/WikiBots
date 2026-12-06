#!/usr/bin/env bash
set -euo pipefail

# A temporary tag is an atomic, repository-wide lock. Neither operation waits
# for another run or overwrites a lock belonging to a different run.
case "${MOEGIRL_EXCLUSIVE_TASK:-interface-deploy}" in
	interface-deploy) task=interface-deploy; label=备用部署 ;;
	news-sender) task=news-sender; label=月报发送 ;;
	*) printf '%s\n' 'Unknown exclusive Moegirl task' >&2; exit 2 ;;
esac
ref="refs/tags/wikibots-lock/moegirl-$task"
git_remote() {
	git -c credential.helper= -c 'credential.helper=!gh auth git-credential' "$@"
}

case "${1:-}" in
	acquire)
		local_tag="${ref#refs/tags/}-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
		git -c user.name=WikiBots -c user.email=github-actions@users.noreply.github.com 			tag -a "$local_tag" -m "${GITHUB_RUN_ID}:${GITHUB_RUN_ATTEMPT}" "${GITHUB_SHA}"
		sha="$(git rev-parse "refs/tags/$local_tag")"
		if ! git_remote push --force-with-lease="$ref:" origin "$sha:$ref"; then
			if line="$(git_remote ls-remote --refs origin "$ref")" && [[ -n "$line" ]]; then
				printf '%s\n' "::error::${label}已在执行；本次不会排队，请等当前任务结束后重新手动触发。"
			else
				printf '%s\n' "::error::无法确认${label}已取得锁；本次不会执行。"
			fi
			exit 1
		fi
		printf 'sha=%s\nattempt=%s\n' "$sha" "$GITHUB_RUN_ATTEMPT" >> "$GITHUB_OUTPUT"
		;;
	release)
		sha="${2:-}"
		if [[ ! "$sha" =~ ^[a-f0-9]{40}$ ]]; then
			printf '%s\n' "::error::缺少本次${label}的锁标识，拒绝解锁。"
			exit 1
		fi
		# The lease makes deletion conditional on still owning this exact lock.
		if ! git_remote push --force-with-lease="$ref:$sha" origin ":$ref"; then
			printf '%s\n' "::error::${label}锁未能释放；请核实没有正在执行的任务后再处理锁。"
			exit 1
		fi
		;;
	*)
		printf '%s\n' 'Usage: interface-deploy-lock.sh acquire|release [sha]' >&2
		exit 2
		;;
esac
