#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# A filter for output that ends in a public log or artefact: <command> 2>&1 | scripts/public-log.sh | tee …
# Takes out what names a person's Mac or account: the home folder, the account's temporary folder (its name
# stays the same for years), the machine's identifier, addresses in memory and exported variables.
# LC_ALL: in a UTF-8 locale one invalid byte would end sed, and the log with it.
exec env LC_ALL=C sed -l -E -e "s#$HOME#~#g" -e 's#(/private)?/var/folders/[^/[:space:]]+/[^/[:space:]"'\'']+#(tmp)#g' \
  -e 's/id([:=])[0-9A-Fa-f-]{16,}/id\1(removed)/g' -e 's/0x[0-9A-Fa-f]{9,}/0x(removed)/g' -e '/^ *export [A-Za-z_][A-Za-z0-9_]*\\?=/d'
