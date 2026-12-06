#!/usr/bin/env bash
set -euo pipefail

# A temporary tag is an atomic, repository-wide lock. Neither operation waits
# for another deployment or overwrites a lock belonging to a different run.
ref=refs/tags/wikibots-lock/moegirl-interface-deploy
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
				printf '%s\n' '::error::备用部署已被占用；本次不会排队，请等当前部署结束后重新手动触发。'
			else
				printf '%s\n' '::error::无法确认备用部署已取得锁；本次不会部署。'
			fi
			exit 1
		fi
		printf 'sha=%s\nattempt=%s\n' "$sha" "$GITHUB_RUN_ATTEMPT" >> "$GITHUB_OUTPUT"
		;;
	release)
		sha="${2:-}"
		if [[ ! "$sha" =~ ^[a-f0-9]{40}$ ]]; then
			printf '%s\n' '::error::缺少本次备用部署的锁标识，拒绝解锁。'
			exit 1
		fi
		# The lease makes deletion conditional on still owning this exact lock.
		if ! git_remote push --force-with-lease="$ref:$sha" origin ":$ref"; then
			printf '%s\n' '::error::备用部署锁未能释放；请核实没有正在执行的部署后再处理锁。'
			exit 1
		fi
		;;
	*)
		printf '%s\n' 'Usage: interface-deploy-lock.sh acquire|release [sha]' >&2
		exit 2
		;;
esac
