import { BlameInfo, GitGlanceConfig, GlancePreset } from "../types";
import { formatDateByStyle, formatShortDate, formatAbsoluteDate } from "./date";

export interface PresetDefinition {
  format: string;
  uncommittedFormat: string;
}

export const PRESET_DEFINITIONS: Record<GlancePreset, PresetDefinition> = {
  default: {
    format: "${author}, ${time}: ${message}",
    uncommittedFormat: "${author}, ${time}: ${message}",
  },
  minimalist: {
    format: "· ${author}, ${time} — ${message}",
    uncommittedFormat: "· ${author}, ${time} — ${message}",
  },
  playful: {
    format: "👀 ${author}, ${time} • 🚀 ${message}",
    uncommittedFormat: "✨ ${author}, ${time} • 📝 ${message}",
  },
  terminal: {
    format: '// git:${author} @ ${hash} (${time}) "${message}"',
    uncommittedFormat: '// git:${author} (${time}) "${message}"',
  },
  github: {
    format: "@${author}, ${time}: ${message}",
    uncommittedFormat: "@${author}, ${time}: ${message}",
  },
  breadcrumb: {
    format: "› ${author} › ${time} › ${message}",
    uncommittedFormat: "› ${author} › ${time} › ${message}",
  },
  bento: {
    format: "⚡ ${author} │ ⏱️ ${time} │ 💬 ${message}",
    uncommittedFormat: "⚡ ${author} │ ⏱️ ${time} │ 📝 ${message}",
  },
  comment: {
    format: "/* by ${author}, ${time}: ${message} */",
    uncommittedFormat: "/* by ${author}, ${time}: ${message} */",
  },
  custom: {
    format: "${author}, ${time}: ${message}",
    uncommittedFormat: "${author}, ${time}: ${message}",
  },
};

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

/**
 * Formats the inline blame string according to active preset and user configuration.
 */
export function formatInlineText(
  blame: BlameInfo,
  config: GitGlanceConfig,
): string {
  // settings.json can hold a value outside the enum
  const preset = Object.prototype.hasOwnProperty.call(
    PRESET_DEFINITIONS,
    config.preset,
  )
    ? PRESET_DEFINITIONS[config.preset]
    : PRESET_DEFINITIONS.default;
  const isCustom = config.preset === "custom";

  // Each token is computed only when the template uses it: this runs on every cursor move.
  const shared = (token: string): string => {
    switch (token) {
      case "prefix":
        return config.prefix;
      case "time":
        return formatDateByStyle(blame.authorDate, config.dateStyle);
      case "date":
        return formatShortDate(blame.authorDate);
      case "isoDate":
        return formatAbsoluteDate(blame.authorDate);
      case "message":
        return truncateText(blame.summary, config.maxMessageLength);
      default:
        return "";
    }
  };

  if (blame.isUncommitted) {
    const uncommittedTemplate = isCustom
      ? config.uncommittedFormat
      : preset.uncommittedFormat;

    return uncommittedTemplate.replace(
      /\$\{(prefix|author|message|time|date|isoDate)\}/g,
      (_, token: string) => (token === "author" ? blame.author : shared(token)),
    );
  }

  const template = isCustom ? config.format : preset.format;

  return template.replace(
    /\$\{(prefix|author|time|date|isoDate|message|hash|shortHash|fullHash|email|authorEmail)\}/g,
    (_, token: string) => {
      switch (token) {
        case "author":
          return blame.isCurrentUser ? "You" : blame.author;
        case "hash":
        case "shortHash":
          return blame.shortSha;
        case "fullHash":
          return blame.sha;
        case "email":
          return blame.authorEmail ? `<${blame.authorEmail}>` : "";
        case "authorEmail":
          return blame.authorEmail;
        default:
          return shared(token);
      }
    },
  );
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
