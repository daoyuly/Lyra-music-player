# Observe Windows' default render endpoint during the generated tone, outside Lyra.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public class RenderMeter {
    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface Enumerator {
        void EnumAudioEndpoints(int flow, int state, out IntPtr devices);
        void GetDefaultAudioEndpoint(int flow, int role, out Device device);
    }
    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface Device {
        void Activate(ref Guid iid, int context, IntPtr parameters, [MarshalAs(UnmanagedType.IUnknown)] out object meter);
    }
    [ComImport, Guid("C02216F6-8C67-4B5B-9D00-D008E73E0064"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface Meter {
        void GetPeakValue(out float peak);
    }
    readonly Meter meter;
    public RenderMeter() {
        var cls = Type.GetTypeFromCLSID(new Guid("BCDE0395-E52F-467C-8E3D-C4579291692E"));
        var devices = (Enumerator)Activator.CreateInstance(cls);
        devices.GetDefaultAudioEndpoint(0, 0, out var device);
        var id = typeof(Meter).GUID;
        device.Activate(ref id, 23, IntPtr.Zero, out var value);
        meter = (Meter)value;
    }
    public float Peak() {
        meter.GetPeakValue(out var peak);
        return peak;
    }
}
'@
$meter = [RenderMeter]::new()
$probe = Start-Process node -ArgumentList "$env:RUNNER_TEMP\probe\windows-playback.mjs" -NoNewWindow -PassThru
$peak = 0
$quiet = 0
$paused = [Collections.Generic.List[double]]::new()
$marker = "$env:RUNNER_TEMP\measure-tone"
while (-not $probe.WaitForExit(40)) {
    if (Test-Path "$marker-paused") {
        $paused.Add($meter.Peak())
    }
    if (Test-Path $marker) { $peak = [Math]::Max([double]$peak, [double]$meter.Peak()) }
}
if ($probe.ExitCode -ne 0) { throw 'Playback probe failed' }
$samples = $paused.Count
if ($samples -lt 30) { throw 'Insufficient pause samples' }
$quiet = ($paused | Select-Object -Last 20 | Measure-Object -Maximum).Maximum
$trace = "playing=$peak pauseStart=$($paused[0]) pauseMid=$($paused[[int]($samples/2)]) pauseFinalMax=$quiet samples=$samples"
if ( $peak -le 0.0001 -or $peak -le 5 * $quiet) {
    throw "Inconclusive Windows audio measurement: $trace"
}
Write-Host "::notice::PASS Windows render endpoint $trace"
$trace | Set-Content "$env:LYRA_REPORT\endpoint.txt"
