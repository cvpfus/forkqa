#!/bin/bash
# One-time sandbox setup on a fresh ForkQA run disk (runs inside disk.exec).
# Chromium needs system libraries that fresh sandboxes lack, so we copy them onto the disk once.
set -e
mkdir -p /mnt/archil/pw && cd /mnt/archil/pw
export PLAYWRIGHT_BROWSERS_PATH=/mnt/archil/pw/browsers
[ -f package.json ] || npm init -y >/dev/null
npm i playwright@1 @playwright/test@1 axe-core@4 @axe-core/playwright@4 >/dev/null 2>&1
npx playwright install chromium >/dev/null 2>&1
ls /usr/lib/x86_64-linux-gnu | sort > /tmp/before.txt
npx playwright install-deps chromium >/dev/null 2>&1
ls /usr/lib/x86_64-linux-gnu | sort > /tmp/after.txt
mkdir -p libs
for f in $(comm -13 /tmp/before.txt /tmp/after.txt | grep -E '\.so'); do cp -a /usr/lib/x86_64-linux-gnu/$f libs/ 2>/dev/null || true; done
for s in $(comm -13 /tmp/before.txt /tmp/after.txt | grep -v '\.so'); do [ -d /usr/lib/x86_64-linux-gnu/$s ] && cp -a /usr/lib/x86_64-linux-gnu/$s libs/ || true; done
echo FORKQA_SETUP_OK
