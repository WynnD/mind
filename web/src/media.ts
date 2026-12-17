export const MEDIA_ACCEPT =
  ".png,.jpg,.jpeg,.webp,.gif,.pdf,.mp3,.m4a,.wav,.ogg,.mp4,.webm,.mov,.txt,.md";

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(1)} ${units[index]}`;
}

export function mediaKindLabel(kind: "image" | "pdf" | "audio" | "video" | "text"): string {
  return kind === "pdf" ? "PDF" : kind.toUpperCase();
}
