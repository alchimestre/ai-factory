# Sourced by the bench scripts. Usage: git_host_kind <namespace>
# Prints `bare` when the forgejo StatefulSet runs deploy/git-host.ts, else `forgejo`.
# When the StatefulSet cannot be read it prints `forgejo` (never `bare` by guess) and says so on stderr.
GIT_HOST_BARE_ROOT=/data/git/factory
git_host_kind() {
  local command
  if ! command=$(kubectl -n "$1" get statefulset forgejo -o jsonpath='{.spec.template.spec.containers[0].command}{.spec.template.spec.containers[0].args}'); then
    echo "cannot read the forgejo StatefulSet in namespace $1; assuming Forgejo" >&2
    echo forgejo
    return 0
  fi
  case $command in
    *deploy/git-host.ts*) echo bare ;;
    *) echo forgejo ;;
  esac
}
