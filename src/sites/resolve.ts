// Which Search Console property a `site` argument means.
//
// Search Console has two kinds of property, and the difference is load-bearing:
//
// - a DOMAIN property, `sc-domain:example.com`, covers every protocol and every
//   subdomain (http, https, www, m, blog...);
// - a URL-PREFIX property, `https://www.example.com/`, covers exactly that
//   scheme, host and path. http vs https, www vs bare, and the trailing slash
//   each make a different property, and the API wants the string byte for byte.
//
// A third kind, the PLATFORM property (`sc-creator-profile:tiktok.com/user/xyz`),
// is a creator's YouTube, Instagram, TikTok or X profile as it shows on Google
// Search. It has search analytics but no URLs of its own, so URL Inspection and
// sitemaps do not apply. sites.list tags it with `platformProperty`.
//
// A model naturally writes "example.com" or "https://example.com", neither of
// which is a property id. So every tool resolves its `site` against the
// property list (sites.list) here, in one place, and every response says which
// property it actually read (`site`) and, when that differs from what was
// asked, why (`resolved_site`). Nothing here talks to the network.

import { PreconditionError } from "#/client/errors";

export type PermissionLevel =
  | "siteOwner"
  | "siteFullUser"
  | "siteRestrictedUser"
  | "siteUnverifiedUser"
  | (string & {});

/** Set by sites.list on platform properties only. `platform` is lower case: youtube, instagram, tiktok, x. */
export type PlatformProperty = { platform?: string; handle?: string };

export type SiteEntry = {
  siteUrl: string;
  permissionLevel: PermissionLevel;
  platformProperty?: PlatformProperty;
};

export type SiteKind = "domain" | "url-prefix" | "platform";

export type Resolution = {
  siteUrl: string;
  permissionLevel: PermissionLevel;
  kind: SiteKind;
  /** Set when the input was not the property id verbatim: what was chosen, and why. */
  note?: string;
};

const DOMAIN_PREFIX = "sc-domain:";
const PLATFORM_PREFIX = "sc-creator-profile:";

export const siteKind = (siteUrl: string): SiteKind =>
  siteUrl.startsWith(DOMAIN_PREFIX)
    ? "domain"
    : siteUrl.startsWith(PLATFORM_PREFIX)
      ? "platform"
      : "url-prefix";

/** A handle compared without its @ and case: "@MgCrea" and "mgcrea" are one handle. */
const handleKey = (handle: string): string => handle.trim().replace(/^@/, "").toLowerCase();

/** `host` keeps a non-default port (it is part of a URL-prefix property); `hostname` does not. */
type ParsedPrefix = { scheme: string; host: string; hostname: string; path: string };

/** `https://Example.com/blog` → {https, example.com, /blog/}. Undefined if not http(s). */
const parsePrefix = (value: string): ParsedPrefix | undefined => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  const path = url.pathname.endsWith("/") ? url.pathname : `${url.pathname}/`;
  // URL lower-cases the host and drops default ports; the path stays as typed.
  return { scheme: url.protocol.slice(0, -1), host: url.host, hostname: url.hostname, path };
};

const prefixKey = (p: ParsedPrefix): string => `${p.scheme}://${p.host}${p.path}`;

/**
 * A host as the URL parser normalises it: lower case, IDN to punycode
 * (`bücher.de` → `xn--bcher-kva.de`). Undefined when it is not a host at all.
 */
const asciiHost = (host: string): string | undefined => {
  try {
    const url = new URL(`http://${host}`);
    return url.username || url.password || url.pathname !== "/" ? undefined : url.hostname;
  } catch {
    return undefined;
  }
};

const domainOf = (siteUrl: string): string => {
  const raw = siteUrl.slice(DOMAIN_PREFIX.length).toLowerCase();
  return asciiHost(raw) ?? raw;
};

/** Does a domain property for `domain` cover `host`? It covers itself and every subdomain. */
const domainCovers = (domain: string, host: string): boolean =>
  host === domain || host.endsWith(`.${domain}`);

const toggleWww = (host: string): string =>
  host.startsWith("www.") ? host.slice(4) : `www.${host}`;

const choose = (entry: SiteEntry, note?: string): Resolution => ({
  siteUrl: entry.siteUrl,
  permissionLevel: entry.permissionLevel,
  kind: siteKind(entry.siteUrl),
  ...(note ? { note } : {}),
});

/** https before http when a bare host matches both URL-prefix properties. */
const byScheme = (a: SiteEntry, b: SiteEntry): number =>
  Number(b.siteUrl.startsWith("https:")) - Number(a.siteUrl.startsWith("https:"));

const notFound = (input: string, sites: SiteEntry[], hint?: string): PreconditionError =>
  new PreconditionError(
    `No Search Console property matches "${input}" for the signed-in account.` +
      (hint ? ` ${hint}` : ""),
    {
      remedy:
        sites.length === 0
          ? "This Google account has no Search Console properties. Sign in with the account that has " +
            "access (gsc_auth_login), or have an owner add it under Search Console → Settings → Users " +
            "and permissions."
          : "Pass one of the accessible properties exactly as listed (gsc_list_sites lists them), or " +
            "sign in with the account that has access to this one (gsc_auth_login).",
      details: { accessible_properties: sites.map((s) => s.siteUrl) },
    },
  );

/**
 * Resolve `input` to one of `sites`. Accepts the property id itself
 * (`sc-domain:example.com`, `https://example.com/`), a URL missing its
 * trailing slash or differing only in host case, or a bare host
 * (`example.com`). Throws a PreconditionError listing the accessible
 * properties when nothing matches.
 *
 * Order, most specific first:
 * 1. Exact property id.
 * 2. `sc-domain:<host>` — case-insensitive on the domain.
 * 3. A URL with a scheme — matched as a URL-prefix property after normalizing
 *    host case and the trailing slash. Never widened to a domain property: a
 *    caller who typed a scheme chose a URL-prefix property, and silently
 *    reading the whole domain instead would change what the numbers mean. The
 *    error names the domain property, if one covers it, instead.
 * 3b. `sc-creator-profile:...`: a platform property, case-insensitively.
 * 3c. `@handle`: the platform property with that handle; an error lists
 *    them when several platforms share it.
 * 4. A bare host:
 *    a. the domain property for exactly that host (preferred over URL-prefix
 *       ones, which it is a superset of — the response says so);
 *    b. URL-prefix properties at that host's root, https first;
 *    c. a domain property covering the host (`www.example.com` →
 *       `sc-domain:example.com`);
 *    d. URL-prefix properties at the www-toggled host's root.
 */
export const resolveSite = (input: string, sites: SiteEntry[]): Resolution => {
  const raw = input.trim();
  if (!raw) throw notFound(input, sites);

  // 1. Verbatim.
  const exact = sites.find((s) => s.siteUrl === raw);
  if (exact) return choose(exact);

  const domains = sites.filter((s) => siteKind(s.siteUrl) === "domain");
  const prefixes = sites
    .filter((s) => siteKind(s.siteUrl) === "url-prefix")
    .map((s) => ({ entry: s, parsed: parsePrefix(s.siteUrl) }))
    .filter((p): p is { entry: SiteEntry; parsed: ParsedPrefix } => p.parsed !== undefined);

  // 2. A domain property id with different case or stray whitespace/slash.
  if (raw.toLowerCase().startsWith(DOMAIN_PREFIX)) {
    const wanted = domainOf(raw.replace(/\/+$/, ""));
    const hit = domains.find((d) => domainOf(d.siteUrl) === wanted);
    if (hit) return choose(hit, `"${input}" resolved to the domain property ${hit.siteUrl}.`);
    throw notFound(input, sites);
  }

  // 3b. A platform property id with different case or a stray trailing slash.
  if (raw.toLowerCase().startsWith(PLATFORM_PREFIX)) {
    const wanted = raw.replace(/\/+$/, "").toLowerCase();
    const hit = sites.find(
      (s) => siteKind(s.siteUrl) === "platform" && s.siteUrl.toLowerCase() === wanted,
    );
    if (hit) return choose(hit, `"${input}" resolved to the platform property ${hit.siteUrl}.`);
    throw notFound(input, sites);
  }

  // 3c. A profile handle.
  if (raw.startsWith("@")) {
    const wanted = handleKey(raw);
    const hits = sites.filter(
      (s) =>
        siteKind(s.siteUrl) === "platform" &&
        s.platformProperty?.handle !== undefined &&
        handleKey(s.platformProperty.handle) === wanted,
    );
    const [hit, ...others] = hits;
    if (hit && others.length === 0) {
      return choose(
        hit,
        `"${input}" resolved to the ${hit.platformProperty?.platform ?? "platform"} property ${hit.siteUrl}.`,
      );
    }
    if (hit) {
      throw new PreconditionError(
        `The handle "${input}" names ${hits.length} platform properties: ${hits.map((s) => s.siteUrl).join(", ")}.`,
        { remedy: "Pass the one you mean by its exact site_url (gsc_list_sites lists them)." },
      );
    }
    throw notFound(input, sites, "No platform property has this handle.");
  }

  // 3. A URL with a scheme: URL-prefix only.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    const parsed = parsePrefix(raw);
    if (!parsed) throw notFound(input, sites, "Only http and https URLs can be properties.");
    const key = prefixKey(parsed);
    const hit = prefixes.find((p) => prefixKey(p.parsed) === key);
    if (hit) {
      return choose(
        hit.entry,
        `"${input}" resolved to the URL-prefix property ${hit.entry.siteUrl} (property ids are exact, ` +
          "trailing slash included).",
      );
    }
    const covering = domains.find((d) => domainCovers(domainOf(d.siteUrl), parsed.hostname));
    const sibling = prefixes.find(
      (p) => p.parsed.host === parsed.host || p.parsed.host === toggleWww(parsed.host),
    );
    const hint = covering
      ? `There is no URL-prefix property for it, but the domain property ${covering.siteUrl} covers ` +
        `${parsed.hostname}: pass site "${covering.siteUrl}" (and filter by page to narrow it).`
      : sibling
        ? `A different URL-prefix property exists for this host: ${sibling.entry.siteUrl}. http vs https, ` +
          "www, and the path are each separate properties."
        : undefined;
    throw notFound(input, sites, hint);
  }

  // 4. A bare host, possibly with a port, a path or a trailing slash (ignored).
  //    Parsed as a URL so case, IDN and a default port normalise the same way
  //    the property URLs did.
  let bare: URL;
  try {
    bare = new URL(`http://${raw}`);
  } catch {
    throw notFound(input, sites);
  }
  if (bare.username || bare.password || !/^[a-z0-9.-]+$/.test(bare.hostname)) {
    throw notFound(input, sites);
  }
  // `host` (with any port) for URL-prefix matching, `hostname` for domain properties.
  const host = bare.host;
  const hostname = bare.hostname;
  const rootPrefixesAt = (h: string): SiteEntry[] =>
    prefixes
      .filter((p) => p.parsed.host === h && p.parsed.path === "/")
      .map((p) => p.entry)
      .toSorted(byScheme);

  const sameHostPrefixes = rootPrefixesAt(host);
  const domainExact = domains.find((d) => domainOf(d.siteUrl) === hostname);
  if (domainExact) {
    const also = sameHostPrefixes.map((s) => s.siteUrl);
    return choose(
      domainExact,
      `"${input}" resolved to the domain property ${domainExact.siteUrl}, which covers every protocol ` +
        "and subdomain." +
        (also.length > 0
          ? ` URL-prefix properties also exist (${also.join(", ")}); pass one explicitly to read only it.`
          : ""),
    );
  }

  const [firstPrefix, ...otherPrefixes] = sameHostPrefixes;
  if (firstPrefix) {
    return choose(
      firstPrefix,
      `"${input}" resolved to the URL-prefix property ${firstPrefix.siteUrl}.` +
        (otherPrefixes.length > 0
          ? ` Also accessible: ${otherPrefixes.map((s) => s.siteUrl).join(", ")} — a separate property.`
          : ""),
    );
  }

  const covering = domains
    .filter((d) => domainCovers(domainOf(d.siteUrl), hostname))
    // The longest domain is the closest one (blog.example.com before example.com).
    .toSorted((a, b) => b.siteUrl.length - a.siteUrl.length)[0];
  if (covering) {
    return choose(
      covering,
      `"${input}" resolved to the domain property ${covering.siteUrl}, which covers ${host} and every ` +
        "other subdomain of it. Filter by page to read only this host.",
    );
  }

  const [toggled, ...otherToggled] = rootPrefixesAt(toggleWww(host));
  if (toggled) {
    return choose(
      toggled,
      `"${input}" resolved to the URL-prefix property ${toggled.siteUrl} (note the www difference).` +
        (otherToggled.length > 0
          ? ` Also accessible: ${otherToggled.map((s) => s.siteUrl).join(", ")}.`
          : ""),
    );
  }

  throw notFound(input, sites);
};

/** Does `url` fall inside the property? Used before spending URL Inspection quota. */
export const urlInProperty = (url: string, siteUrl: string): boolean => {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (siteKind(siteUrl) === "platform") return false;
  if (siteKind(siteUrl) === "domain") return domainCovers(domainOf(siteUrl), parsed.hostname);
  const prefix = parsePrefix(siteUrl);
  if (!prefix) return false;
  const candidate = `${parsed.protocol.slice(0, -1)}://${parsed.host}${parsed.pathname}`;
  return (
    candidate.startsWith(prefixKey(prefix)) || `${candidate}/` === prefixKey(prefix) // the root itself, without its slash
  );
};
