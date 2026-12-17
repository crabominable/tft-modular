import { defineConfig, loadEnv } from "vite";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function listBuiltFiles(directory: string, prefix = ""): Promise<string[]> {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await listBuiltFiles(path.join(directory, entry.name), relative));
    else if (entry.name !== "sw.js") files.push(`/${relative}`);
  }
  return files.sort();
}

function offlinePrecachePlugin() {
  return {
    name: "tft-offline-precache",
    async closeBundle() {
      const dist = path.resolve(__dirname, "dist");
      const serviceWorker = path.resolve(__dirname, "public", "sw.js");
      const output = path.join(dist, "sw.js");
      const [template, files] = await Promise.all([
        fs.readFile(serviceWorker, "utf8"),
        listBuiltFiles(dist),
      ]);
      const precache = ["/", ...files.filter((file) => file !== "/sw.js")];
      const generated = template.replace(/const PRECACHE = \[[\s\S]*?\];/, `const PRECACHE = ${JSON.stringify(precache, null, 2)};`);
      await fs.writeFile(output, generated, "utf8");
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, __dirname, "VITE_");
  return {
    root: __dirname,
    publicDir: "public",
    server: {
      fs: { allow: ["../.."] },
    },
    resolve: {
      alias: {
        "@mod": path.resolve(__dirname, "../../mods/reference-mod"),
      },
    },
    optimizeDeps: {
      exclude: ["@tft/plugin-loader", "@tft/plugin-schema"],
    },
    build: {
      target: "es2022",
      outDir: "dist",
      emptyOutDir: true,
    },
    plugins: [
    offlinePrecachePlugin(),
    {
      name: "abu-connect-src-policy",
      transformIndexHtml(html) {
        const sources = new Set<string>(["'self'"]);
        const addOrigin = (value: string | undefined, protocols: Set<string>): void => {
          if (!value) return;
          try {
            const url = new URL(value);
            if (!protocols.has(url.protocol) || url.username || url.password || url.search || url.hash) return;
            sources.add(`${url.protocol}//${url.host}`);
          } catch {
            // The public client reports invalid deployment values before use.
          }
        };
        const apiUrl = env.VITE_ABU_PUBLIC_API_URL?.trim();
        addOrigin(apiUrl, new Set(["https:"]));
        if (apiUrl) {
          try {
            const api = new URL(apiUrl);
            if (api.protocol === "https:" && !api.username && !api.password && !api.search && !api.hash) {
              sources.add(`wss://${api.host}`);
            }
          } catch {
            // Keep the policy same-origin when no valid API origin is configured.
          }
        }
        addOrigin(env.VITE_ABU_OIDC_ISSUER?.trim(), new Set(["https:"]));
        for (const origin of (env.VITE_ABU_CSP_CONNECT_ORIGINS ?? "").split(",").map((item) => item.trim()).filter(Boolean)) {
          addOrigin(origin, new Set(["https:", "wss:"]));
        }
        const policy = `connect-src ${[...sources].join(" ")};`;
        const meta = `<meta http-equiv="Content-Security-Policy" content="${policy}">`;
        return html.replace("</head>", `  ${meta}\n</head>`);
      },
    },
    ],
  };
});
