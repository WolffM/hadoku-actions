#!/bin/sh
# Stand-in npm for publish-range's selftest: the newest version, 0.4.7, was
# published from $FAKE_GITHEAD (the selftest sets it to HEAD~1).
case "$3" in
  versions) echo '["0.4.6","0.4.7"]' ;;
  gitHead) echo "$FAKE_GITHEAD" ;;
  *) echo "fake-range-npm: unexpected $*" >&2; exit 2 ;;
esac
