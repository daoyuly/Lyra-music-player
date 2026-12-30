# Provision only the disposable Actions VM. Never bundle a driver with Lyra.
$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or
    $env:LYRA_RUNNER_ENVIRONMENT -ne 'github-hosted' -or $env:RUNNER_ARCH -ne 'X64') {
    throw 'This script is only for GitHub-hosted Windows x64 runners.'
}

foreach ($name in 'AudioEndpointBuilder', 'Audiosrv') {
    if ((Get-Service $name).StartType -eq 'Disabled') {
        Set-Service -Name $name -StartupType Manual
    }
    Start-Service -Name $name
}

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class RunnerAudio {
    [DllImport("winmm.dll")]
    public static extern uint waveOutGetNumDevs();

    // Equivalent to DevCon Install for this root-enumerated MEDIA device.
    // Use Windows' built-in APIs instead of downloading an unsigned DevCon.
    [StructLayout(LayoutKind.Sequential)]
    struct DeviceInfo {
        public int Size;
        public Guid ClassGuid;
        public uint DevInst;
        public IntPtr Reserved;
    }

    [DllImport("setupapi.dll", SetLastError=true)]
    static extern IntPtr SetupDiCreateDeviceInfoList(ref Guid type, IntPtr parent);
    [DllImport("setupapi.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern bool SetupDiCreateDeviceInfoW(IntPtr list, string name, ref Guid type,
        string description, IntPtr parent, uint flags, ref DeviceInfo info);
    [DllImport("setupapi.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern bool SetupDiSetDeviceRegistryPropertyW(IntPtr list, ref DeviceInfo info,
        uint property, byte[] value, int length);
    [DllImport("setupapi.dll", SetLastError=true)]
    static extern bool SetupDiCallClassInstaller(uint operation, IntPtr list, ref DeviceInfo info);
    [DllImport("setupapi.dll")]
    static extern bool SetupDiDestroyDeviceInfoList(IntPtr list);
    [DllImport("newdev.dll", SetLastError=true, CharSet=CharSet.Unicode)]
    static extern bool UpdateDriverForPlugAndPlayDevicesW(IntPtr parent, string id,
        string inf, uint flags, out bool reboot);

    static void Check(bool ok) {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    public static bool Install(string inf) {
        const string id = "VBAudioVACWDM";
        var media = new Guid("4d36e96c-e325-11ce-bfc1-08002be10318");
        var device = new DeviceInfo { Size = Marshal.SizeOf<DeviceInfo>() };
        var list = SetupDiCreateDeviceInfoList(ref media, IntPtr.Zero);
        Check(list != new IntPtr(-1));
        try {
            Check(SetupDiCreateDeviceInfoW(list, "MEDIA", ref media, null, IntPtr.Zero,
                1 /* DICD_GENERATE_ID */, ref device));
            byte[] ids = Encoding.Unicode.GetBytes(id + "\0\0");
            Check(SetupDiSetDeviceRegistryPropertyW(list, ref device,
                1 /* SPDRP_HARDWAREID */, ids, ids.Length));
            Check(SetupDiCallClassInstaller(0x19 /* DIF_REGISTERDEVICE */, list, ref device));
            bool reboot;
            Check(UpdateDriverForPlugAndPlayDevicesW(IntPtr.Zero, id, inf,
                4 /* INSTALLFLAG_NONINTERACTIVE */, out reboot));
            return reboot;
        } finally {
            SetupDiDestroyDeviceInfoList(list);
        }
    }
}
'@

function Wait-ForRenderDevice([int]$Seconds) {
    for ($i = 0; $i -lt $Seconds; $i++) {
        if ([RunnerAudio]::waveOutGetNumDevs() -gt 0) { return $true }
        Start-Sleep -Seconds 1
    }
    return $false
}

if (-not (Wait-ForRenderDevice 5)) {
    Write-Host 'No playback endpoint. Provisioning signed VB-CABLE on the runner.'
    $dir = Join-Path $env:RUNNER_TEMP ([guid]::NewGuid().ToString())
    New-Item -ItemType Directory -Path $dir | Out-Null
    $archive = Join-Path $dir 'driver.zip'
    Invoke-WebRequest -Uri 'https://download.vb-audio.com/Download_CABLE/VBCABLE_Driver_Pack46.zip' -OutFile $archive -TimeoutSec 60
    $expected = 'bc44e8974191a5a2427d6c979e2dab08dbb09925f3f435dfa2f0ba3e45b6eb90'
    if ((Get-FileHash $archive -Algorithm SHA256).Hash -ne $expected) {
        throw 'Unexpected VB-CABLE archive hash. Review upstream changes before updating the pin.'
    }
    Expand-Archive -LiteralPath $archive -DestinationPath $dir
    $signature = Get-AuthenticodeSignature (Join-Path $dir 'vbaudio_cable64_win10.cat')
    if ($signature.Status -ne 'Valid' -or
        $signature.SignerCertificate.Subject -notmatch 'CN=Microsoft Windows Hardware Compatibility Publisher(,|$)') {
        throw "Unexpected VB-CABLE catalog signature: $($signature.StatusMessage)"
    }

    $reboot = [RunnerAudio]::Install((Join-Path $dir 'vbMmeCable64_win10.inf'))
    Write-Host "Driver requested reboot: $reboot"
    if (-not (Wait-ForRenderDevice 10)) {
        Restart-Service -Name AudioEndpointBuilder -Force
        Start-Service -Name Audiosrv
        if (-not (Wait-ForRenderDevice 15)) {
            Get-PnpDevice -Class Media -PresentOnly | Format-Table
            throw 'No Windows playback endpoint appeared after driver installation.'
        }
    }
}
Write-Host "Available Windows playback devices: $([RunnerAudio]::waveOutGetNumDevs())"
