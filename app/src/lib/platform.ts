// WebView2 exposes Win32 even when the host is a 64-bit Windows machine.
// This is presentation logic only. Native feature access is enforced in Rust.
export function isWindows(): boolean {
  return typeof navigator !== "undefined" && /^Win/i.test(navigator.platform);
}
