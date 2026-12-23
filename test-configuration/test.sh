#!/bin/sh

# install homebridge
npm install -g --unsafe-perm homebridge@${HOMEBRIDGE_VERSION-latest}

# test configuration
# --kill-after is not used: the timeout shipped with Ubuntu 26.04 (uutils) kills right away with it.
# It is not needed either, Homebridge force-exits by itself 5 seconds after the signal.
DEBUG=* timeout --signal SIGINT 20s homebridge --debug --no-qrcode --user-storage-path ./test-configuration --plugin-path ./
status=$?

# 124 = stopped by timeout, i.e. Homebridge was still running after 20 seconds.
# Homebridge's own exit code can't be used: on SIGINT 1.x exits with 130, 2.x with 0.
if [ $status -eq 124 ]; then
	exit 0
fi

echo "Homebridge exited unexpectedly with status $status"
exit 1
