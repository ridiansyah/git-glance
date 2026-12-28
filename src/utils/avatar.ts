import * as fs from "fs";
import * as path from "path";
import * as crypto from "crypto";
import * as os from "os";
import { ParsedRemote, detectProvider } from "./remote";

const AVATAR_COLORS = [
  "#6366f1", // Indigo
  "#8b5cf6", // Violet
  "#ec4899", // Pink
  "#f43f5e", // Rose
  "#10b981", // Emerald
  "#06b6d4", // Cyan
  "#3b82f6", // Blue
  "#f59e0b", // Amber
  "#14b8a6", // Teal
  "#a855f7", // Purple
];

const FETCH_TIMEOUT_MS = 2500;
const MEMORY_CACHE_LIMIT = 200;
const NOT_FOUND_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Avatar files unused for this long are deleted; photos are downloaded again when needed. */
const DISK_CACHE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
/** File names the current version writes. Anything else is left from an older version. */
const CURRENT_AVATAR_FILE =
  /^[0-9a-f]{32}_(?:(?:photo|initials)_v6\.svg|none_v6)$/;
const MAX_IMAGE_BYTES = 256 * 1024;
const MAX_JSON_BYTES = 1024 * 1024;

/** Undocumented, but needs no token and works for commits in private repositories. */
const GITHUB_AVATAR_BY_EMAIL = "https://avatars.githubusercontent.com/u/e?s=28&email=";
/** `.invalid` can't be registered, so GitHub always answers with its default picture. */
const GITHUB_DEFAULT_AVATAR = `${GITHUB_AVATAR_BY_EMAIL}nobody%40git-glance.invalid`;

export type AvatarReadyListener = (key: string, avatarPath: string) => void;

export interface AvatarCommit {
  sha: string;
  remote?: ParsedRemote;
}

/**
 * A photo URL, "none" when the source answered that there is no photo, or "retry"
 * when the answer may change later (offline, rate limited). `defaultUrl` serves the
 * picture the host sends for unknown emails; getting that same picture means "none".
 */
type Lookup = { url: string; defaultUrl?: string } | "none" | "retry";

/** Reads the type from the bytes: the content-type header is untrusted and ends up in an SVG. */
function imageType(data: Buffer): string | null {
  if (data.subarray(0, 4).toString("latin1") === "\x89PNG") {
    return "image/png";
  }
  if (data.subarray(0, 3).toString("latin1") === "\xff\xd8\xff") {
    return "image/jpeg";
  }
  if (data.subarray(0, 4).toString("latin1") === "GIF8") {
    return "image/gif";
  }
  if (
    data.subarray(0, 4).toString("latin1") === "RIFF" &&
    data.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

export class AvatarService {
  private avatarDir: string;
  private memoryCache = new Map<string, string>();
  private fetchingSet = new Set<string>();
  /** Default pictures by URL, downloaded once per session. */
  private defaultPictures = new Map<string, Promise<Buffer | null>>();
  private listeners: AvatarReadyListener[] = [];

  constructor(
    storagePath?: string,
    private log: (message: string) => void = () => {},
  ) {
    let dir = "";
    if (storagePath) {
      try {
        dir = path.join(storagePath, "avatars");
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
      } catch {
        dir = "";
      }
    }

    if (!dir) {
      dir = path.join(os.tmpdir(), "git-glance-avatars");
      try {
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
      } catch {
        // ignore
      }
    }

    this.avatarDir = dir;
  }

  /**
   * Registers a listener triggered whenever a background avatar download completes.
   */
  public onAvatarReady(listener: AvatarReadyListener): { dispose: () => void } {
    this.listeners.push(listener);
    return {
      dispose: () => {
        this.listeners = this.listeners.filter((l) => l !== listener);
      },
    };
  }

  private notifyAvatarReady(key: string, avatarPath: string) {
    for (const listener of this.listeners) {
      try {
        listener(key, avatarPath);
      } catch {
        // ignore listener errors
      }
    }
  }

  /**
   * Computes the unique cache key for a given blame identity.
   */
  public getAvatarKey(author: string, email: string): string {
    const cleanEmail = email.toLowerCase().trim();
    if (cleanEmail.length > 0) {
      return cleanEmail;
    }
    const cleanAuthor = author.toLowerCase().trim();
    return cleanAuthor.length > 0 ? cleanAuthor : "unknown";
  }

  /**
   * Retrieves or generates a local avatar file path for the given author.
   * With `allowRemote` false, only the local initials badge is used and nothing is fetched.
   */
  public getAvatarPath(
    author: string,
    email: string,
    allowRemote: boolean,
    commit?: AvatarCommit,
  ): string | null {
    const key = this.getAvatarKey(author, email);
    const memoryKey = allowRemote ? key : `initials:${key}`;
    if (this.memoryCache.has(memoryKey)) {
      return this.memoryCache.get(memoryKey)!;
    }

    const hash = crypto.createHash("md5").update(key).digest("hex");
    const photoSvgPath = path.join(this.avatarDir, `${hash}_photo_v6.svg`);
    const initialsSvgPath = path.join(
      this.avatarDir,
      `${hash}_initials_v6.svg`,
    );
    const notFoundPath = path.join(this.avatarDir, `${hash}_none_v6`);

    // 1. If photo SVG was already downloaded and wrapped, use it!
    if (allowRemote && fs.existsSync(photoSvgPath)) {
      this.markUsed(photoSvgPath);
      this.remember(memoryKey, photoSvgPath);
      return photoSvgPath;
    }

    // 2. Ensure compact 14x14 initials SVG exists
    if (fs.existsSync(initialsSvgPath)) {
      this.markUsed(initialsSvgPath);
    } else {
      try {
        const svgContent = this.generateInitialsSvg(author, key);
        fs.writeFileSync(initialsSvgPath, svgContent, "utf8");
      } catch {
        return null;
      }
    }

    this.remember(memoryKey, initialsSvgPath);

    // 3. Fetch the photo in the background, unless a recent lookup found none
    if (
      allowRemote &&
      !this.fetchingSet.has(key) &&
      !this.isRecentlyNotFound(notFoundPath)
    ) {
      this.fetchingSet.add(key);
      this.fetchRemoteAvatar(email, photoSvgPath, notFoundPath, key, commit);
    }

    return initialsSvgPath;
  }

  private remember(key: string, avatarPath: string) {
    if (this.memoryCache.size >= MEMORY_CACHE_LIMIT) {
      const oldest = this.memoryCache.keys().next();
      if (!oldest.done) {
        this.memoryCache.delete(oldest.value);
      }
    }
    this.memoryCache.set(key, avatarPath);
  }

  /** Moves the mtime to now, so `pruneDiskCache` in any window keeps files still in use. */
  private markUsed(avatarPath: string) {
    const now = new Date();
    fs.promises.utimes(avatarPath, now, now).catch(() => {});
  }

  private isRecentlyNotFound(notFoundPath: string): boolean {
    try {
      return Date.now() - fs.statSync(notFoundPath).mtimeMs < NOT_FOUND_TTL_MS;
    } catch {
      return false;
    }
  }

  /**
   * Generates a crisp, circular 14x14 SVG badge with user initials.
   */
  public generateInitialsSvg(name: string, seed: string): string {
    const initials = this.extractInitials(name);
    const bgColor = this.pickColor(seed);

    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14" width="14" height="14">
  <circle cx="7" cy="7" r="7" fill="${bgColor}" />
  <text x="7" y="7.2" text-anchor="middle" dominant-baseline="central" fill="#ffffff" font-family="-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif" font-size="6.5" font-weight="700" letter-spacing="-0.3">${initials}</text>
</svg>`;
  }

  /**
   * Wraps downloaded raster image bytes into a circular 14x14 SVG wrapper.
   */
  public wrapImageInSvg(base64Data: string, mimeType: string): string {
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14" width="14" height="14">
  <defs>
    <clipPath id="avatarClip">
      <circle cx="7" cy="7" r="7" />
    </clipPath>
  </defs>
  <image href="data:${mimeType};base64,${base64Data}" width="14" height="14" preserveAspectRatio="xMidYMid slice" clip-path="url(#avatarClip)" />
  <circle cx="7" cy="7" r="6.6" fill="none" stroke="#ffffff22" stroke-width="0.8" />
</svg>`;
  }

  /**
   * Extracts 1-2 uppercase initials from a person's name.
   */
  public extractInitials(name: string): string {
    const clean = name.trim().replace(/[^\p{L}\s]/gu, "");
    if (!clean) return "GL";

    const parts = clean.split(/\s+/).filter(Boolean);
    if (parts.length === 0) return "GL";
    if (parts.length === 1) {
      return parts[0].substring(0, 2).toUpperCase();
    }
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  private pickColor(seed: string): string {
    let hash = 0;
    for (let i = 0; i < seed.length; i++) {
      hash = (hash << 5) - hash + seed.charCodeAt(i);
      hash |= 0;
    }
    return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
  }

  /**
   * Fetches the author photo in the background. Only sources tied to the commit
   * email are used, so a photo always belongs to the commit's author:
   *   1. GitHub noreply email → that GitHub user
   *   2. The repository host: GitHub or GitLab by email, Bitbucket Cloud or
   *      Gitea/Forgejo by commit
   *   3. Gravatar for the email
   * When every source answers "no photo", that's remembered on disk for a week.
   */
  private async fetchRemoteAvatar(
    email: string,
    targetSvgPath: string,
    notFoundPath: string,
    key: string,
    commit?: AvatarCommit,
  ) {
    const cleanEmail = email.toLowerCase().trim();
    let shouldRetry = false;

    const candidates: Array<() => Promise<Lookup>> = [];

    const noreplyMatch = cleanEmail.match(
      /^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$/,
    );
    if (noreplyMatch !== null) {
      const username = noreplyMatch[1];
      candidates.push(async () => ({
        url: `https://github.com/${encodeURIComponent(username)}.png?size=28`,
      }));
    }

    const remote = commit?.remote;
    if (noreplyMatch === null && remote !== undefined && commit !== undefined) {
      const lookup = this.hostLookup(remote, commit.sha, cleanEmail);
      if (lookup !== null) {
        candidates.push(lookup);
      }
    }

    if (cleanEmail.length > 0 && !cleanEmail.includes("noreply")) {
      const hash = crypto.createHash("md5").update(cleanEmail).digest("hex");
      candidates.push(async () => ({
        url: `https://www.gravatar.com/avatar/${hash}?s=28&d=404`,
      }));
    }

    for (const lookup of candidates) {
      try {
        const result = await lookup();
        const photo = typeof result === "string" ? result : await this.downloadPhoto(result);
        if (photo === "retry") {
          shouldRetry = true;
          continue;
        }
        if (photo === "none" || typeof result === "string") {
          continue;
        }
        await fs.promises.writeFile(
          targetSvgPath,
          this.wrapImageInSvg(photo.data.toString("base64"), photo.type),
          "utf8",
        );
        this.remember(key, targetSvgPath);
        this.notifyAvatarReady(key, targetSvgPath);
        this.log(`Avatar ${cleanEmail}: photo from ${new URL(result.url).host}`);
        return;
      } catch (error) {
        this.log(`Avatar ${cleanEmail}: lookup failed (${String(error)})`);
        shouldRetry = true;
      }
    }

    this.log(
      shouldRetry
        ? `Avatar ${cleanEmail}: no photo yet, retrying next session`
        : `Avatar ${cleanEmail}: no photo found, showing initials for a week`,
    );

    if (!shouldRetry) {
      try {
        fs.writeFileSync(notFoundPath, "", "utf8");
      } catch {
        // ignore
      }
    }
  }

  private async downloadPhoto(source: {
    url: string;
    defaultUrl?: string;
  }): Promise<{ data: Buffer; type: string } | "none" | "retry"> {
    const { host } = new URL(source.url);
    const response = await this.download(source.url, MAX_IMAGE_BYTES);
    if (response === null || response.status === 429 || response.status >= 500) {
      this.log(`Avatar: ${host} ${response === null ? "unreachable" : `answered ${response.status}`}`);
      return "retry";
    }
    if (response.status !== 200 || response.data === null) {
      return "none";
    }
    const type = imageType(response.data);
    if (type === null) {
      return "none";
    }
    if (source.defaultUrl !== undefined) {
      const defaultPicture = await this.getDefaultPicture(source.defaultUrl);
      if (defaultPicture === null) {
        return "retry";
      }
      if (defaultPicture.equals(response.data)) {
        return "none";
      }
    }
    return { data: response.data, type };
  }

  private getDefaultPicture(url: string): Promise<Buffer | null> {
    let picture = this.defaultPictures.get(url);
    if (picture === undefined) {
      picture = this.download(url, MAX_IMAGE_BYTES).then((response) => {
        if (response === null || response.status !== 200 || response.data === null) {
          this.defaultPictures.delete(url);
          return null;
        }
        return response.data;
      });
      this.defaultPictures.set(url, picture);
    }
    return picture;
  }

  /** Picks the photo lookup offered by the repository host, if it has one. */
  private hostLookup(
    remote: ParsedRemote,
    sha: string,
    email: string,
  ): (() => Promise<Lookup>) | null {
    const baseUrl = `${remote.scheme}//${remote.host}${remote.port ? `:${remote.port}` : ""}`;
    const segments = remote.path.split("/");
    const owner = segments[segments.length - 2];
    const repo = segments[segments.length - 1];

    switch (detectProvider(remote)) {
      case "github": {
        // GitHub Enterprise has no public lookup by email; its authors use Gravatar.
        if (remote.host !== "github.com" || !email.includes("@") || email.includes("noreply")) {
          return null;
        }
        return async () => ({
          url: `${GITHUB_AVATAR_BY_EMAIL}${encodeURIComponent(email)}`,
          defaultUrl: GITHUB_DEFAULT_AVATAR,
        });
      }
      case "gitlab": {
        if (email.length === 0) {
          return null;
        }
        return () =>
          this.lookupJson(
            `${baseUrl}/api/v4/avatar?email=${encodeURIComponent(email)}&size=28`,
            (body) => {
              const url = (body as { avatar_url?: unknown }).avatar_url;
              // GitLab falls back to a Gravatar identicon; the Gravatar lookup below handles that email.
              return typeof url === "string" && !url.includes("gravatar.com") ? url : null;
            },
          );
      }
      case "bitbucket-cloud": {
        if (owner === undefined) {
          return null;
        }
        return () =>
          this.lookupJson(
            `https://api.bitbucket.org/2.0/repositories/${owner}/${repo}/commit/${sha}`,
            (body) => {
              const href = (
                body as { author?: { user?: { links?: { avatar?: { href?: unknown } } } } }
              ).author?.user?.links?.avatar?.href;
              return typeof href === "string" ? href : null;
            },
          );
      }
      case "generic": {
        if (owner === undefined) {
          return null;
        }
        // Gitea, Forgejo and Codeberg; other hosts answer 404 and fall through to Gravatar.
        return () =>
          this.lookupJson(
            `${baseUrl}/api/v1/repos/${owner}/${repo}/git/commits/${sha}`,
            (body) => {
              const url = (body as { author?: { avatar_url?: unknown } | null }).author
                ?.avatar_url;
              return typeof url === "string" ? url : null;
            },
          );
      }
      default:
        return null;
    }
  }

  private async lookupJson(
    apiUrl: string,
    pickUrl: (body: unknown) => string | null,
  ): Promise<Lookup> {
    const response = await this.download(apiUrl, MAX_JSON_BYTES, "application/json");
    if (response === null || response.status === 429 || response.status >= 500) {
      return "retry";
    }
    if (response.status !== 200 || response.data === null) {
      return "none";
    }
    const url = pickUrl(JSON.parse(response.data.toString("utf8")));
    return url === null ? "none" : { url };
  }

  /**
   * GET with one timeout for headers and body. `data` is null for error answers and
   * bodies over `maxBytes`; the result is null on network errors and timeouts.
   */
  private async download(
    url: string,
    maxBytes: number,
    accept?: string,
  ): Promise<{ status: number; data: Buffer | null } | null> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        redirect: "follow",
        headers: accept === undefined ? undefined : { accept },
      });
      const { status, body } = response;
      if (!response.ok || body === null) {
        await body?.cancel();
        return { status, data: null };
      }

      const reader = body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          return { status, data: Buffer.concat(chunks) };
        }
        size += value.byteLength;
        if (size > maxBytes) {
          this.log(`Avatar: ${new URL(url).host} sent more than ${maxBytes / 1024} KB, ignored`);
          await reader.cancel();
          return { status, data: null };
        }
        chunks.push(value);
      }
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Deletes avatar files left by older versions and files unused for 90 days (the
   * mtime moves on every first use per session), except the ones this window uses.
   * Returns how many files were deleted.
   */
  public async pruneDiskCache(now: number = Date.now()): Promise<number> {
    let names: string[];
    try {
      names = await fs.promises.readdir(this.avatarDir);
    } catch {
      return 0;
    }

    const inUse = new Set(this.memoryCache.values());
    let deleted = 0;
    for (const name of names) {
      const filePath = path.join(this.avatarDir, name);
      if (inUse.has(filePath)) {
        continue;
      }
      try {
        const stat = await fs.promises.stat(filePath);
        if (!stat.isFile()) {
          continue;
        }
        if (CURRENT_AVATAR_FILE.test(name) && now - stat.mtimeMs < DISK_CACHE_TTL_MS) {
          continue;
        }
        await fs.promises.unlink(filePath);
        deleted++;
      } catch {
        // Deleted meanwhile or not ours to delete
      }
    }
    if (deleted > 0) {
      this.log(`Avatar cache: deleted ${deleted} old file(s)`);
    }
    return deleted;
  }

  /**
   * Cleans up in-memory caches and listeners.
   */
  public dispose() {
    this.memoryCache.clear();
    this.fetchingSet.clear();
    this.listeners = [];
  }
}
