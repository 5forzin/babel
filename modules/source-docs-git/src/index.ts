import fs from "node:fs";
import path from "node:path";
import type { KnowledgeSearchResult } from "@babel-harness/contracts";
import { defineBabelModule } from "@babel-harness/sdk";

function parseRssItems(xml: string, feedUrl: string): KnowledgeSearchResult[] {
  const results: KnowledgeSearchResult[] = [];
  const itemMatches = xml.match(/<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi) ?? [];
  for (const block of itemMatches.slice(0, 25)) {
    const title = (block.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "")
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/<[^>]+>/g, "")
      .trim();
    const link =
      block.match(/<link[^>]*href=["']([^"']+)["']/i)?.[1] ??
      block.match(/<link[^>]*>([\s\S]*?)<\/link>/i)?.[1]?.trim() ??
      feedUrl;
    const summary = (
      block.match(/<(?:description|summary|content)[^>]*>([\s\S]*?)<\/(?:description|summary|content)>/i)?.[1] ?? ""
    )
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const published =
      block.match(/<(?:pubDate|published|updated)[^>]*>([\s\S]*?)<\/(?:pubDate|published|updated)>/i)?.[1]?.trim() ??
      null;

    if (title) {
      results.push({
        sourceId: "docs.rss",
        sourceName: "RSS Feeds",
        title,
        snippet: summary.slice(0, 360),
        url: link,
        publishedAt: published,
        tags: ["rss", "feed"]
      });
    }
  }
  return results;
}

export const docsAndSinksModule = defineBabelModule({
  manifest: {
    id: "babel.source-docs-git",
    name: "Docs, RSS Feeds & Webhook Sink",
    version: "0.1.0",
    description:
      "Search local Markdown documentation folders, query configured RSS/Atom feeds, and deliver Automation run reports to Discord/Slack/HTTP webhooks.",
    author: "Babel",
    capabilities: ["knowledge-source", "automation-sink"],
    permissions: ["fs:read", "network"],
    settingsSchema: [
      {
        key: "docsFolders",
        label: "Local Docs Folders (comma-separated)",
        type: "string",
        description: "Absolute paths to Markdown documentation directories or cloned knowledge repos."
      },
      {
        key: "rssFeeds",
        label: "RSS / Atom Feed URLs (comma-separated)",
        type: "string",
        description: "Feeds queried during babel_research (e.g. engineering blogs, security advisories)."
      },
      {
        key: "webhookUrl",
        label: "Automation Webhook URL",
        type: "secret",
        description: "Optional Discord, Slack, or custom HTTP webhook endpoint for automation summaries."
      }
    ]
  },
  activate(ctx) {
    ctx.registerKnowledgeSource({
      id: "docs.local-markdown",
      name: "Local & Git Docs Index",
      description: "Full-text search across configured local documentation folders and cloned Markdown repos.",
      domain: "docs",
      async search(query, opts): Promise<KnowledgeSearchResult[]> {
        const raw = opts.getSetting("docsFolders");
        if (typeof raw !== "string" || !raw.trim()) return [];
        const folders = raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
        if (terms.length === 0) return [];

        const matches: KnowledgeSearchResult[] = [];
        const scanDir = (dir: string, depth: number) => {
          if (depth > 4 || matches.length >= opts.limit * 3 || !fs.existsSync(dir)) return;
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              scanDir(full, depth + 1);
            } else if (entry.isFile() && /\.(md|mdx|txt)$/i.test(entry.name)) {
              const stat = fs.statSync(full);
              if (stat.size > 200_000) continue;
              const content = fs.readFileSync(full, "utf8");
              const lower = content.toLowerCase();
              const hits = terms.filter((t) => lower.includes(t)).length;
              if (hits === terms.length) {
                const idx = lower.indexOf(terms[0]);
                const start = Math.max(0, idx - 80);
                matches.push({
                  sourceId: "docs.local-markdown",
                  sourceName: path.basename(dir),
                  title: entry.name,
                  snippet: content.slice(start, start + 340).replace(/\s+/g, " ").trim(),
                  url: full,
                  score: hits,
                  tags: ["docs", "markdown"]
                });
              }
            }
          }
        };

        for (const folder of folders) scanDir(folder, 0);
        return matches.slice(0, opts.limit);
      }
    });

    ctx.registerKnowledgeSource({
      id: "docs.rss",
      name: "RSS & Atom Feeds",
      description: "Searches titles and summaries from user-configured RSS/Atom feeds.",
      domain: "feeds",
      async search(query, opts): Promise<KnowledgeSearchResult[]> {
        const raw = opts.getSetting("rssFeeds");
        if (typeof raw !== "string" || !raw.trim()) return [];
        const feeds = raw
          .split(",")
          .map((s) => s.trim())
          .filter((u) => /^https?:\/\//i.test(u));
        const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
        const all: KnowledgeSearchResult[] = [];
        await Promise.all(
          feeds.slice(0, 6).map(async (feedUrl) => {
            try {
              const res = await fetch(feedUrl, { signal: opts.signal ?? AbortSignal.timeout(7000) });
              if (!res.ok) return;
              const xml = await res.text();
              const items = parseRssItems(xml, feedUrl).filter((it) => {
                const hay = `${it.title} ${it.snippet}`.toLowerCase();
                return terms.every((t) => hay.includes(t));
              });
              all.push(...items);
            } catch {
              // ignore individual feed timeout
            }
          })
        );
        return all.slice(0, opts.limit);
      }
    });

    ctx.registerAutomationSink({
      id: "babel.sink-webhook",
      name: "HTTP / Discord / Slack Webhook",
      description: "Delivers automation run output as a clean webhook POST payload.",
      async deliver(payload, sinkCtx) {
        const webhookUrl = sinkCtx.getSetting("webhookUrl");
        if (typeof webhookUrl !== "string" || !/^https?:\/\//i.test(webhookUrl.trim())) {
          return { ok: false, detail: "Webhook URL is not configured in module settings." };
        }
        const summaryText = `[Babel Automation] ${payload.automationName} (${payload.status}) on ${payload.nodeId}\n\n${payload.outputText.slice(0, 1600)}`;
        const body = webhookUrl.includes("discord.com")
          ? { content: summaryText }
          : { text: summaryText, payload };
        const res = await fetch(webhookUrl.trim(), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(8000)
        });
        return { ok: res.ok, detail: `HTTP ${res.status}` };
      }
    });
  }
});

export default docsAndSinksModule;
