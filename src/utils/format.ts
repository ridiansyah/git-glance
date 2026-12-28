import { BlameInfo, GitGlanceConfig } from "../types";
import { formatDateByStyle } from "./date";

/**
 * Shortens text to `maxLength` characters (code points, so emoji aren't split),
 * ending with "…". A limit of 0 or less disables truncation.
 */
export function truncateText(text: string, maxLength: number): string {
  if (maxLength <= 0) {
    return text;
  }
  const chars = Array.from(text);
  if (chars.length <= maxLength) {
    return text;
  }
  return chars.slice(0, Math.max(1, maxLength - 1)).join("").trimEnd() + "…";
}

/** Builds the inline text: `Author, 3 days ago: Commit message`. */
export function formatInlineText(
  blame: BlameInfo,
  config: Pick<GitGlanceConfig, "dateStyle" | "maxMessageLength">,
): string {
  const author = blame.isCurrentUser ? "You" : blame.author;
  const time = formatDateByStyle(blame.authorDate, config.dateStyle);
  return `${author}, ${time}: ${truncateText(blame.summary, config.maxMessageLength)}`;
}

/**
 * Escapes characters that have special meaning in markdown, plus `<`, `>` and `&`
 * so text can't open an HTML tag, autolink, or entity.
 */
export function escapeMarkdown(text: string): string {
  if (!text) {
    return "";
  }
  return text.replace(/([\\`*_{}[\]()#+\-.!|<>&])/g, "\\$1");
}
