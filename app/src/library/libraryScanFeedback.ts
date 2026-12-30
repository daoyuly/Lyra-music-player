import { open } from "@tauri-apps/plugin-dialog";

export function chooseLibraryDirectory() {
  return open({ title: "选择音乐文件夹", directory: true, multiple: false });
}

export type EmptyReason = "empty" | "unsupported" | "undecodable";

export function emptyMessage(reason?: EmptyReason): string {
  switch (reason) {
    case "empty": return "文件夹是空的。请放入歌曲后重试，或选择其他文件夹。";
    case "unsupported": return "没有找到支持的音频格式。请选择含 MP3、FLAC 或 WAV 等文件的文件夹。";
    case "undecodable": return "这些音频都无法解码。请检查文件是否损坏，或选择其他文件夹。";
    default: return "没有扫描到音乐，请检查目录后重试。";
  }
}

export function scanError(error: unknown): string {
  const detail = error instanceof Error ? error.message : String(error);
  if (/permission denied|access (?:is )?denied|operation not permitted|os error (1|5|13)\b|拒绝访问|没有权限/i.test(detail)) {
    return "没有读取权限。请在系统设置中允许 Lyra 访问该文件夹，或选择其他文件夹。";
  }
  return "扫描失败，请检查目录后重试。" + detail;
}
