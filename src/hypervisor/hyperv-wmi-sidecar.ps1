<#
.SYNOPSIS
    Persistent Hyper-V WMI v2 (root\virtualization\v2) Display & HID sidecar.
.DESCRIPTION
    Holds live ManagementObject handles to Msvm_Keyboard, Msvm_SyntheticMouse,
    and Msvm_VirtualSystemManagementService for a single VM, reading NDJSON
    commands from stdin and writing NDJSON replies to stdout.
    Avoids per-event PowerShell startup overhead so 60 Hz mouse / 20 Hz keyboard
    pacing works smoothly with zero guest agent and zero guest networking.
#>
param(
    [Parameter(Mandatory = $true)]
    [string]$VmName
)

$ErrorActionPreference = "Stop"

$csharp = @"
using System;
using System.IO;
using System.Management;

public sealed class HypervWmiBridge
{
    private readonly ManagementScope _scope;
    private readonly ManagementObject _vm;
    private readonly ManagementObject _vssd;
    private readonly ManagementObject _vsms;
    private readonly ManagementObject _keyboard;
    private readonly ManagementObject _mouse;

    public HypervWmiBridge(string vmName)
    {
        _scope = new ManagementScope(@"\\.\root\virtualization\v2");
        _scope.Connect();

        var escaped = vmName.Replace("\\", "\\\\").Replace("'", "\\'");
        using (var searcher = new ManagementObjectSearcher(
            _scope,
            new ObjectQuery("SELECT * FROM Msvm_ComputerSystem WHERE ElementName = '" + escaped + "'")))
        {
            foreach (ManagementObject obj in searcher.Get())
            {
                _vm = obj;
                break;
            }
        }
        if (_vm == null)
        {
            throw new InvalidOperationException("Hyper-V VM not found: " + vmName);
        }

        foreach (ManagementObject svc in new ManagementClass(_scope, new ManagementPath("Msvm_VirtualSystemManagementService"), null).GetInstances())
        {
            _vsms = svc;
            break;
        }
        if (_vsms == null)
        {
            throw new InvalidOperationException("Msvm_VirtualSystemManagementService not found");
        }

        foreach (ManagementObject rel in _vm.GetRelated("Msvm_VirtualSystemSettingData"))
        {
            var st = rel["VirtualSystemType"] as string;
            if (st == null || st.StartsWith("Microsoft:Hyper-V:System:Realized", StringComparison.OrdinalIgnoreCase))
            {
                _vssd = rel;
                break;
            }
        }
        if (_vssd == null)
        {
            foreach (ManagementObject rel in _vm.GetRelated("Msvm_VirtualSystemSettingData"))
            {
                _vssd = rel;
                break;
            }
        }

        foreach (ManagementObject kb in _vm.GetRelated("Msvm_Keyboard"))
        {
            _keyboard = kb;
            break;
        }
        foreach (ManagementObject ms in _vm.GetRelated("Msvm_SyntheticMouse"))
        {
            _mouse = ms;
            break;
        }
        if (_keyboard == null)
        {
            throw new InvalidOperationException("Msvm_Keyboard not attached to VM: " + vmName);
        }
        if (_mouse == null)
        {
            throw new InvalidOperationException("Msvm_SyntheticMouse not attached to VM: " + vmName);
        }
    }

    public uint TypeScancodes(byte[] scancodes)
    {
        using (var inParams = _keyboard.GetMethodParameters("TypeScancodes"))
        {
            inParams["Scancodes"] = scancodes;
            using (var outParams = _keyboard.InvokeMethod("TypeScancodes", inParams, null))
            {
                return Convert.ToUInt32(outParams["ReturnValue"]);
            }
        }
    }

    public uint SetAbsolutePosition(int x, int y)
    {
        using (var inParams = _mouse.GetMethodParameters("SetAbsolutePosition"))
        {
            inParams["HorizontalPosition"] = x;
            inParams["VerticalPosition"] = y;
            using (var outParams = _mouse.InvokeMethod("SetAbsolutePosition", inParams, null))
            {
                return Convert.ToUInt32(outParams["ReturnValue"]);
            }
        }
    }

    public uint SetButtonState(int buttonIndex, bool isDown)
    {
        using (var inParams = _mouse.GetMethodParameters("SetButtonState"))
        {
            inParams["ButtonIndex"] = buttonIndex;
            inParams["IsDown"] = isDown;
            using (var outParams = _mouse.InvokeMethod("SetButtonState", inParams, null))
            {
                return Convert.ToUInt32(outParams["ReturnValue"]);
            }
        }
    }

    public uint SetScrollPosition(int delta)
    {
        using (var inParams = _mouse.GetMethodParameters("SetScrollPosition"))
        {
            inParams["ScrollPositionDelta"] = delta;
            using (var outParams = _mouse.InvokeMethod("SetScrollPosition", inParams, null))
            {
                return Convert.ToUInt32(outParams["ReturnValue"]);
            }
        }
    }

    public string CaptureThumbnailRgb565Base64(ushort width, ushort height)
    {
        using (var inParams = _vsms.GetMethodParameters("GetVirtualSystemThumbnailImage"))
        {
            inParams["TargetSystem"] = _vssd.Path.Path;
            inParams["WidthPixels"] = width;
            inParams["HeightPixels"] = height;
            using (var outParams = _vsms.InvokeMethod("GetVirtualSystemThumbnailImage", inParams, null))
            {
                var rv = Convert.ToUInt32(outParams["ReturnValue"]);
                if (rv != 0)
                {
                    throw new InvalidOperationException("GetVirtualSystemThumbnailImage failed with ReturnValue=" + rv);
                }
                var imageData = outParams["ImageData"] as byte[];
                if (imageData == null || imageData.Length == 0)
                {
                    throw new InvalidOperationException("GetVirtualSystemThumbnailImage returned empty ImageData");
                }
                return Convert.ToBase64String(imageData);
            }
        }
    }
}
"@

Add-Type -TypeDefinition $csharp -ReferencedAssemblies "System.Management"

function Write-Reply($obj) {
    [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
}

try {
    $bridge = New-Object HypervWmiBridge($VmName)
    Write-Reply @{ type = "ready"; vmName = $VmName }
} catch {
    Write-Reply @{ type = "fatal"; error = $_.Exception.Message }
    exit 1
}

while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    $trimmed = $line.Trim()
    if ($trimmed.Length -eq 0) { continue }

    try {
        $cmd = $trimmed | ConvertFrom-Json
        switch ($cmd.type) {
            "scancodes" {
                [byte[]]$bytes = @($cmd.bytes | ForEach-Object { [byte]$_ })
                $rv = $bridge.TypeScancodes($bytes)
                if ($cmd.id) { Write-Reply @{ id = $cmd.id; ok = ($rv -eq 0); returnValue = $rv } }
            }
            "move" {
                $rv = $bridge.SetAbsolutePosition([int]$cmd.x, [int]$cmd.y)
                if ($cmd.id) { Write-Reply @{ id = $cmd.id; ok = ($rv -eq 0); returnValue = $rv } }
            }
            "button" {
                $rv = $bridge.SetButtonState([int]$cmd.buttonIndex, [bool]$cmd.isDown)
                if ($cmd.id) { Write-Reply @{ id = $cmd.id; ok = ($rv -eq 0); returnValue = $rv } }
            }
            "scroll" {
                $rv = $bridge.SetScrollPosition([int]$cmd.delta)
                if ($cmd.id) { Write-Reply @{ id = $cmd.id; ok = ($rv -eq 0); returnValue = $rv } }
            }
            "screenshot" {
                $b64 = $bridge.CaptureThumbnailRgb565Base64([uint16]$cmd.width, [uint16]$cmd.height)
                Write-Reply @{ id = $cmd.id; ok = $true; rgb565Base64 = $b64; width = [int]$cmd.width; height = [int]$cmd.height }
            }
            "quit" {
                if ($cmd.id) { Write-Reply @{ id = $cmd.id; ok = $true } }
                break
            }
            default {
                if ($cmd.id) { Write-Reply @{ id = $cmd.id; ok = $false; error = "unknown command: $($cmd.type)" } }
            }
        }
    } catch {
        $reqId = $null
        try { $reqId = ($trimmed | ConvertFrom-Json).id } catch {}
        Write-Reply @{ id = $reqId; ok = $false; error = $_.Exception.Message }
    }
}
