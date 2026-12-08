# Babel Module SDK Guide (`@babel-harness/sdk`)

Babel discovers modules automatically from:

1. Built-in first-party modules (`modules/*`)
2. User global modules (`~/.babel/modules/<your-module>/babel.module.json`)
3. Workspace-scoped modules (`<workspace>/.babel/modules/<your-module>/babel.module.json`)

## Option 1: Zero-Code Library Pack (Declarative UI Components)

Create `~/.babel/modules/my-ui-pack/babel.module.json`:

```json
{
  "id": "community.my-ui-pack",
  "name": "My UI Component Pack",
  "version": "1.0.0",
  "description": "Reusable React + Tailwind components indexed into Babel's Living Library.",
  "capabilities": ["library-pack"],
  "libraryFolder": "./components",
  "libraryFramework": "react",
  "libraryTags": ["react", "tailwind", "ui"]
}
```

Drop `.tsx`, `.css`, or `.md` files into `./components`, then click **Reload Modules** in Babel. Every component is indexed into SQLite FTS5 immediately.

## Option 2: Code Module (Tools, Knowledge Sources, Automation Sinks)

```ts
import { defineBabelModule } from "@babel-harness/sdk";

export default defineBabelModule({
  manifest: {
    id: "community.my-connector",
    name: "My Custom Connector",
    version: "1.0.0",
    description: "Adds a custom search source and agent tool.",
    capabilities: ["knowledge-source", "tool"],
    permissions: ["network"],
    settingsSchema: [
      { key: "apiKey", label: "API Key", type: "secret" }
    ]
  },
  activate(ctx) {
    ctx.registerKnowledgeSource({
      id: "my.source",
      name: "My Source",
      description: "Queries my API.",
      domain: "custom",
      async search(query, { getSetting }) {
        const key = getSetting("apiKey");
        return [{ sourceId: "my.source", sourceName: "My Source", title: query, snippet: key ? "Authenticated result" : "Public result" }];
      }
    });
  }
});
```
