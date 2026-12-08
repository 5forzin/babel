import type { KnowledgeSearchResult } from "@babel-harness/contracts";
import { defineBabelModule } from "@babel-harness/sdk";

interface KevEntry {
  cveID: string;
  vendorProject: string;
  product: string;
  vulnerabilityName: string;
  shortDescription: string;
  dateAdded: string;
}

let kevCache: { fetchedAt: number; entries: KevEntry[] } | null = null;

async function fetchKevCatalog(signal?: AbortSignal): Promise<KevEntry[]> {
  if (kevCache && Date.now() - kevCache.fetchedAt < 30 * 60 * 1000) {
    return kevCache.entries;
  }
  const res = await fetch(
    "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json",
    { signal: signal ?? AbortSignal.timeout(8000) }
  );
  if (!res.ok) return kevCache?.entries ?? [];
  const data = (await res.json()) as { vulnerabilities?: KevEntry[] };
  const entries = Array.isArray(data.vulnerabilities) ? data.vulnerabilities : [];
  kevCache = { fetchedAt: Date.now(), entries };
  return entries;
}

export const cyberIntelModule = defineBabelModule({
  manifest: {
    id: "babel.source-cyber-intel",
    name: "Cybersecurity & AppSec Intel",
    version: "0.1.0",
    description:
      "Official security intelligence connectors: NVD CVE API v2, GitHub Security Advisories (GHSA), CISA KEV catalog, and configurable Discourse security forum search API.",
    author: "Babel",
    capabilities: ["knowledge-source", "tool"],
    permissions: ["network"],
    settingsSchema: [
      {
        key: "nvdApiKey",
        label: "NVD API Key (optional)",
        type: "secret",
        description: "Increases NVD CVE API v2 rate limits."
      },
      {
        key: "githubToken",
        label: "GitHub Token (optional)",
        type: "secret",
        description: "Optional PAT for higher GitHub Security Advisories rate limits."
      },
      {
        key: "discourseBaseUrl",
        label: "Security Forum URL (Discourse API)",
        type: "string",
        description: "Optional Discourse-compatible community URL (e.g. https://forum.example.org)."
      },
      {
        key: "discourseApiKey",
        label: "Forum API Key (optional)",
        type: "secret",
        description: "User-supplied official Discourse API key for authenticated searches."
      },
      {
        key: "discourseApiUsername",
        label: "Forum API Username (optional)",
        type: "string",
        description: "Username paired with the Discourse API key."
      }
    ]
  },
  activate(ctx) {
    ctx.registerKnowledgeSource({
      id: "cyber.nvd",
      name: "NVD CVE Database",
      description: "Official NIST National Vulnerability Database v2 keyword & CVE lookup.",
      domain: "cybersecurity",
      async search(query, opts): Promise<KnowledgeSearchResult[]> {
        const trimmed = query.trim();
        if (!trimmed) return [];
        const isCve = /^CVE-\d{4}-\d{4,}$/i.test(trimmed);
        const param = isCve
          ? `cveId=${encodeURIComponent(trimmed.toUpperCase())}`
          : `keywordSearch=${encodeURIComponent(trimmed)}&resultsPerPage=${Math.min(10, Math.max(1, opts.limit))}`;
        const apiKey = opts.getSetting("nvdApiKey");
        const headers: Record<string, string> = { accept: "application/json" };
        if (typeof apiKey === "string" && apiKey.trim()) headers.apiKey = apiKey.trim();

        const res = await fetch(`https://services.nvd.nist.gov/rest/json/cves/2.0?${param}`, {
          headers,
          signal: opts.signal ?? AbortSignal.timeout(9000)
        });
        if (!res.ok) return [];
        const body = (await res.json()) as {
          vulnerabilities?: Array<{
            cve?: {
              id?: string;
              published?: string;
              descriptions?: Array<{ lang?: string; value?: string }>;
            };
          }>;
        };
        return (body.vulnerabilities ?? []).slice(0, opts.limit).map((v) => {
          const id = v.cve?.id ?? "CVE";
          const desc =
            v.cve?.descriptions?.find((d) => d.lang === "en")?.value ??
            v.cve?.descriptions?.[0]?.value ??
            "No description.";
          return {
            sourceId: "cyber.nvd",
            sourceName: "NVD CVE",
            title: id,
            snippet: desc.slice(0, 420),
            url: `https://nvd.nist.gov/vuln/detail/${encodeURIComponent(id)}`,
            publishedAt: v.cve?.published ?? null,
            tags: ["cve", "nvd"]
          };
        });
      }
    });

    ctx.registerKnowledgeSource({
      id: "cyber.ghsa",
      name: "GitHub Security Advisories",
      description: "Reviewed advisories across npm, PyPI, Go, Rust, Maven, and OS packages.",
      domain: "cybersecurity",
      async search(query, opts): Promise<KnowledgeSearchResult[]> {
        const trimmed = query.trim();
        if (!trimmed) return [];
        const token = opts.getSetting("githubToken");
        const headers: Record<string, string> = {
          accept: "application/vnd.github+json",
          "user-agent": "babel-harness"
        };
        if (typeof token === "string" && token.trim()) {
          headers.authorization = `Bearer ${token.trim()}`;
        }
        const url = `https://api.github.com/advisories?per_page=${Math.min(10, opts.limit)}&type=reviewed&affects=${encodeURIComponent(trimmed)}`;
        const res = await fetch(url, {
          headers,
          signal: opts.signal ?? AbortSignal.timeout(8000)
        });
        if (!res.ok) return [];
        const list = (await res.json()) as Array<{
          ghsa_id?: string;
          cve_id?: string;
          summary?: string;
          severity?: string;
          html_url?: string;
          published_at?: string;
        }>;
        if (!Array.isArray(list)) return [];
        return list.slice(0, opts.limit).map((item) => ({
          sourceId: "cyber.ghsa",
          sourceName: "GitHub Advisories",
          title: `${item.ghsa_id ?? "GHSA"}${item.cve_id ? ` (${item.cve_id})` : ""} [${item.severity ?? "unknown"}]`,
          snippet: item.summary ?? "",
          url: item.html_url ?? null,
          publishedAt: item.published_at ?? null,
          tags: ["ghsa", item.severity ?? "advisory"]
        }));
      }
    });

    ctx.registerKnowledgeSource({
      id: "cyber.cisa-kev",
      name: "CISA Known Exploited Vulnerabilities",
      description: "CISA KEV actively exploited vulnerability feed.",
      domain: "cybersecurity",
      async search(query, opts): Promise<KnowledgeSearchResult[]> {
        const entries = await fetchKevCatalog(opts.signal);
        const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
        const matched = entries.filter((e) => {
          const hay = `${e.cveID} ${e.vendorProject} ${e.product} ${e.vulnerabilityName} ${e.shortDescription}`.toLowerCase();
          return terms.every((t) => hay.includes(t));
        });
        return matched.slice(0, opts.limit).map((e) => ({
          sourceId: "cyber.cisa-kev",
          sourceName: "CISA KEV",
          title: `${e.cveID} — ${e.vendorProject} ${e.product}`,
          snippet: `${e.vulnerabilityName}: ${e.shortDescription}`,
          url: `https://nvd.nist.gov/vuln/detail/${encodeURIComponent(e.cveID)}`,
          publishedAt: e.dateAdded,
          tags: ["kev", "exploited"]
        }));
      }
    });

    ctx.registerKnowledgeSource({
      id: "cyber.discourse-forum",
      name: "Configured Security Forum (Discourse API)",
      description: "Queries a user-configured Discourse-powered forum via its official /search.json API.",
      domain: "cybersecurity",
      async search(query, opts): Promise<KnowledgeSearchResult[]> {
        const base = opts.getSetting("discourseBaseUrl");
        if (typeof base !== "string" || !/^https?:\/\//i.test(base.trim())) {
          return [];
        }
        const headers: Record<string, string> = { accept: "application/json" };
        const key = opts.getSetting("discourseApiKey");
        const user = opts.getSetting("discourseApiUsername");
        if (typeof key === "string" && key.trim()) headers["Api-Key"] = key.trim();
        if (typeof user === "string" && user.trim()) headers["Api-Username"] = user.trim();

        const cleanBase = base.trim().replace(/\/+$/, "");
        const res = await fetch(`${cleanBase}/search.json?q=${encodeURIComponent(query)}`, {
          headers,
          signal: opts.signal ?? AbortSignal.timeout(8000)
        });
        if (!res.ok) return [];
        const data = (await res.json()) as {
          topics?: Array<{ id: number; slug?: string; title?: string; created_at?: string }>;
          posts?: Array<{ topic_id: number; blurb?: string; created_at?: string }>;
        };
        const topicById = new Map((data.topics ?? []).map((t) => [t.id, t]));
        return (data.posts ?? []).slice(0, opts.limit).map((p) => {
          const topic = topicById.get(p.topic_id);
          return {
            sourceId: "cyber.discourse-forum",
            sourceName: new URL(cleanBase).hostname,
            title: topic?.title ?? `Topic #${p.topic_id}`,
            snippet: p.blurb ?? "",
            url: topic?.slug ? `${cleanBase}/t/${topic.slug}/${topic.id}` : `${cleanBase}/t/${p.topic_id}`,
            publishedAt: p.created_at ?? topic?.created_at ?? null,
            tags: ["forum", "discourse"]
          };
        });
      }
    });
  }
});

export default cyberIntelModule;
