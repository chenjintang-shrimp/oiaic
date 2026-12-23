#!/usr/bin/env bash
set -euo pipefail
VMRUN="/d/Program Files/VMware/VMware Workstation/vmrun.exe"
VMX='D:\\VMs\\Noilinux-test\\NOI Linux (Mother).vmx'

# VMware may need an explicit runtime toggle after every power-on, even when
# the .vmx already contains sharedFolder0.*. The command is idempotent.
"$VMRUN" enableSharedFolders "$VMX" runtime >/dev/null
"$VMRUN" enableSharedFolders "$VMX" >/dev/null
