#!/bin/sh

# install homebridge
npm install -g --unsafe-perm homebridge@${HOMEBRIDGE_VERSION-latest}

# test configuration
DEBUG=* timeout --kill-after 30s --signal SIGINT 20s homebridge --debug --no-qrcode --user-storage-path ./test-configuration --plugin-path ./
status=$?

# 124 = stopped by timeout, i.e. Homebridge was still running after 20 seconds.
# Homebridge's own exit code can't be used: on SIGINT 1.x exits with 130, 2.x with 0.
if [ $status -eq 124 ]; then
	exit 0
fi

echo "Homebridge exited unexpectedly with status $status"
exit 1
