#!/usr/bin/env node
// Greenroom onboarding helper for a customer's coding agent (skills/greenroom-onboarding).
//
//   node greenroom-onboard.mjs detect [DIR] [--json]
//   node greenroom-onboard.mjs pin [--platform web|ios] [--docs-url URL]
//   node greenroom-onboard.mjs draft [DIR] --out OUTDIR --app SLUG [options]
//   node greenroom-onboard.mjs check DIR [--pin SHA] [--json]
//
// Zero dependencies: node:fs, node:path and the global fetch only. It never
// runs a version-control command or any other process, never reads a secret
// value (it accepts secret NAMES only), never writes outside --out, and never
// uploads anything. Its only network use is reading the public docs for the
// current stable workflow pin, and that is skipped when --pin is given.
//
// Inside the Greenroom repository (this file at skills/greenroom-onboarding/
// scripts/) it reuses packages/production/src/setup.js for the stable pin and
// the reference templates, and scripts/lib/setup-preflight.mjs for the check.
// Standalone, in a customer repository, it uses the vendored equivalents
// below; packages/production/test/onboarding-skill.test.js proves the
// vendored output is byte-identical to the generator's on the plain case.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../..");
const DOCS_ORIGIN = "https://docs.getgreenroom.io";
const WORKFLOW_PATH = "justindc100/greenroom-action/.github/workflows/pass.yml";
const SECRET_NAME = /^[A-Z][A-Z0-9_]{2,63}$/;
const SLUG = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const FILES = { workflow: ".github/workflows/greenroom.yml", environment: ".greenroom/environment.json", contract: ".greenroom/state-contract.json" };
const WEB_PREVIEW_URL = "http://127.0.0.1:4173/";
const IGNORED_DIRS = new Set([".git", "node_modules", "Pods", "build", "dist", ".next", ".vercel", ".claude", ".codex", ".cursor", ".idea", ".vscode", "coverage", "android", "DerivedData", ".expo", "vendor", ".greenroom-draft", "__pycache__", ".build", "web-build"]);
const HIDDEN_DIRS_READ = new Set([".github", ".greenroom"]);
// Directories that are not the app the walk exercises (a co-located backend,
// docs, design files, CI helpers): hosts found there are not the app's.
const NOT_THE_APP = /^(server|backend|api|docs?|design|marketing|fastlane|e2e|__mocks__|tests?|scripts|infra|terraform|\.github|\.greenroom)\//;
// Files whose contents may hold secrets are never read; only *.example and
// *.sample dotenv files are.
const SECRET_FILE = /(^|\/)\.greenroom-session\.json$|(^|\/)\.env(\.[^/]*)?$|(^|\/)(secrets?|credentials?)\.(json|ya?ml)$|\.(pem|p12|key|keystore|jks|mobileprovision)$/;
const DOTENV_EXAMPLE = /(^|\/)\.env(\.[^/]*)?\.(example|sample)$/;
const SOURCE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs|swift|m|mm|json|plist|html|css|yml|yaml|py|sh|rb|txt|template)$/;

// ---------------------------------------------------------------- utilities
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const uniq = (values) => [...new Set(values)];
const posix = (value) => value.split(path.sep).join("/");
const exists = (file) => { try { fs.accessSync(file); return true; } catch { return false; } };
const readText = (file) => { try { return fs.readFileSync(file, "utf8"); } catch { return null; } };
const readJson = (file) => { const text = readText(file); if (text === null) return null; try { return JSON.parse(text); } catch { return null; } };
const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function parseArgs(argv) {
  const values = {}; const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const [key, inline] = arg.slice(2).split(/=(.*)/s);
      if (inline !== undefined) values[key] = inline;
      else if (i + 1 < argv.length && !argv[i + 1].startsWith("--")) values[key] = argv[++i];
      else values[key] = true;
    } else positional.push(arg);
  }
  return { values, positional };
}

// Every file under a working tree, repository-relative with forward slashes.
// Version-control metadata, node_modules, Pods and build products are never sources.
function walk(directory, { extensions = null, limit = 40000 } = {}) {
  const out = [];
  const visit = (dir) => {
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (out.length >= limit) return;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      // Hidden directories are tooling and nested checkouts (.release-worktrees,
      // .claude, .cache), never the app; only .github and .greenroom are read.
      if (entry.isDirectory() && entry.name.startsWith(".") && !HIDDEN_DIRS_READ.has(entry.name)) continue;
      if (entry.isDirectory()) visit(full);
      else {
        const relative = posix(path.relative(directory, full));
        if (SECRET_FILE.test(relative) && !DOTENV_EXAMPLE.test(relative)) continue;
        if (!extensions || extensions.test(entry.name)) out.push(relative);
      }
    }
  };
  visit(directory);
  return out;
}

// Same glob rules as packages/production/src/source-globs.js (vendored: `*`
// within a segment, `**` across segments, `?` one character, trailing `/`
// means everything under the directory).
function globToRegExp(glob) {
  let pattern = String(glob ?? "").trim().replace(/^(?:\.\/)+/, "");
  if (pattern.endsWith("/")) pattern += "**";
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index];
    if (char === "*") {
      if (pattern[index + 1] === "*") { index += 1; if (pattern[index + 1] === "/") { index += 1; source += "(?:.*/)?"; } else source += ".*"; }
      else source += "[^/]*";
    } else if (char === "?") source += "[^/]";
    else source += escapeRegExp(char);
  }
  return new RegExp(`${source}$`);
}
const matchesGlob = (file, glob) => globToRegExp(glob).test(String(file).replace(/^(?:\.\/)+/, ""));

// ------------------------------------------------- reuse inside the Greenroom repo
let repoModules = null;
async function loadRepoModules() {
  if (repoModules !== null) return repoModules || null;
  repoModules = false;
  if (process.env.GREENROOM_ONBOARD_STANDALONE === "1") return null;
  const setup = path.join(REPO_ROOT, "packages/production/src/setup.js");
  const preflight = path.join(REPO_ROOT, "scripts/lib/setup-preflight.mjs");
  if (!exists(setup) || !exists(preflight)) return null;
  try {
    const [setupModule, preflightModule] = await Promise.all([import(pathToFileURL(setup).href), import(pathToFileURL(preflight).href)]);
    repoModules = { ...setupModule, ...preflightModule };
    return repoModules;
  } catch { return null; }
}

// ------------------------------------------------------------------- pin
export async function fetchStablePin({ platform = "web", docsUrl = null } = {}) {
  const url = docsUrl ?? `${DOCS_ORIGIN}/docs/quickstart/${platform === "ios" ? "ios" : "web"}`;
  const response = await fetch(url, { headers: { accept: "text/html" }, signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  const text = await response.text();
  const pins = uniq([...text.matchAll(/pass\.yml@([a-f0-9]{40})/g)].map((match) => match[1]));
  if (pins.length !== 1) throw new Error(pins.length ? `${url} quotes more than one pin (${pins.join(", ")}); ask the user which is stable` : `${url} quotes no pass.yml pin; ask the user for the current stable pin from the quickstart`);
  return { sha: pins[0], uses: `${WORKFLOW_PATH}@${pins[0]}`, source: url };
}

// Which runner release a pin is. Inside the Greenroom repository the trust
// list says (its note names the runner version). A customer's copy reads the
// release label the public CI-workflow reference carries next to the stable
// pin ("pins runner X.Y.Z (commit <sha> ...)"); when the page cannot be read
// or carries no label for that SHA, it says so instead of guessing.
const RELEASE_LABEL = /pins runner (\d+\.\d+\.\d+) \(commit ([a-f0-9]{40})/g;
export function releaseLabelIn(text, sha) {
  const plain = String(text ?? "").replace(/<[^>]+>/g, "").replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, "\"").replace(/&amp;/g, "&");
  for (const match of plain.matchAll(RELEASE_LABEL)) if (match[2] === sha) return `runner ${match[1]}`;
  return null;
}
export async function releaseNameOf(sha, { docsText = null, docsUrl = null, offline = false } = {}) {
  const trust = process.env.GREENROOM_ONBOARD_STANDALONE === "1" ? null : readJson(path.join(REPO_ROOT, "packages/production/config/trusted-workflows.json"));
  const entry = trust?.workflows?.find((item) => item.sha === sha);
  if (entry) return `${entry.note ?? "(no note)"} [status ${entry.status}, since ${entry.since}; from packages/production/config/trusted-workflows.json]`;
  const url = docsUrl ?? `${DOCS_ORIGIN}/docs/reference/ci-workflow`;
  let text = docsText;
  if (text === null && !offline) {
    try { const response = await fetch(url, { headers: { accept: "text/html" }, signal: AbortSignal.timeout(20000) }); text = response.ok ? await response.text() : null; } catch { text = null; }
  }
  if (text === null) return `unknown: ${url} could not be read, so the release this SHA is cannot be resolved here. Quote the SHA (the identity Greenroom trusts) in your setup record and ask Greenroom which runner release it is if an issue or changelog names one.`;
  const label = releaseLabelIn(text, sha);
  if (label) return `${label} (release label read from ${url})`;
  return `unknown: ${url} carries no release label for this SHA (the docs quote the SHA alone). Quote the SHA (the identity Greenroom trusts) in your setup record and ask Greenroom which runner release it is if an issue or changelog names one.`;
}

async function resolvePin(values, platform) {
  if (values.pin) {
    const sha = String(values.pin).replace(/^.*@/, "");
    if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("--pin must be the 40-character commit SHA of Greenroom's reusable workflow (or the full uses: value)");
    return { sha, uses: `${WORKFLOW_PATH}@${sha}`, source: "--pin" };
  }
  const repo = await loadRepoModules();
  if (repo?.PASS_WORKFLOW_USES) { const [, sha] = repo.PASS_WORKFLOW_USES.split("@"); return { sha, uses: repo.PASS_WORKFLOW_USES, source: "packages/production/src/setup.js (stable trusted workflow)" }; }
  if (values.offline) return null;
  return fetchStablePin({ platform, docsUrl: values["docs-url"] ?? null });
}

// ------------------------------------------------------------- detection
const KNOWN_SDK_HOSTS = [
  { dependency: /^react-native-purchases$|^@revenuecat\//, hosts: ["api.revenuecat.com", "api.rc-backup.com"], note: "RevenueCat native SDK; not covered by any JS fetch patch. It falls back to api.rc-backup.com when api.revenuecat.com fails, so list both or a first pass can end on the backup host" },
  { dependency: /^posthog-(react-native|js|node)$/, hosts: ["us.i.posthog.com"], note: "PostHog (us.i.posthog.com by default; eu.i.posthog.com for EU projects; check POSTHOG_HOST)" },
  { dependency: /^@sentry\//, hosts: ["ingest.sentry.io"], note: "Sentry ingest host is o<org>.ingest.<region>.sentry.io from the DSN. A test build compiled without a DSN sends nothing: list no Sentry host at all. Only when the test build carries a DSN, list its exact host (the DSN is a public value the app ships with; never read it from .env)" },
  { dependency: /^react-native-fbsdk-next$|^react-native-fbsdk$/, hosts: ["graph.facebook.com"], note: "Meta SDK attribution and events" },
  { dependency: /^@react-native-google-signin\//, hosts: ["accounts.google.com", "oauth2.googleapis.com"], note: "Google Sign-In (a sign-in journey, out of the session-import contract)" },
  { dependency: /^expo-apple-authentication$/, hosts: ["appleid.apple.com"], note: "Sign in with Apple (a sign-in journey, out of the session-import contract)" },
  { dependency: /^firebase$|^@react-native-firebase\//, hosts: ["firestore.googleapis.com", "firebaseinstallations.googleapis.com"], note: "Firebase; list the products the build uses" },
  { dependency: /^@amplitude\//, hosts: ["api2.amplitude.com"], note: "Amplitude analytics" },
  { dependency: /^mixpanel/, hosts: ["api.mixpanel.com"], note: "Mixpanel analytics" },
  { dependency: /^@segment\//, hosts: ["api.segment.io", "cdn-settings.segment.com"], note: "Segment analytics" },
  { dependency: /^@stripe\//, hosts: ["api.stripe.com"], note: "Stripe" },
  { dependency: /^@supabase\//, hosts: ["<project>.supabase.co"], note: "Supabase; the project host is in the client config" },
  { dependency: /^expo-updates$/, hosts: ["u.expo.dev"], note: "EAS Update; disable updates in the test build or list the host" },
];
const LINK_ONLY_HOSTS = /^(docs\.|www\.)?(apps\.apple\.com|nextjs\.org|registry\.npmjs\.org|unpkg\.com|cdnjs\.cloudflare\.com|your-domain\.com|openapi\.vercel\.sh|react\.doctor|reactnavigation\.org|schemastore\.org|json\.schemastore\.org|play\.google\.com|docs\.expo\.dev|developer\.apple\.com|github\.com|x\.com|twitter\.com|instagram\.com|facebook\.com|linkedin\.com|tiktok\.com|youtube\.com|youtu\.be|reactnative\.dev|reactjs\.org|react\.dev|expo\.dev|nodejs\.org|npmjs\.com|pubmed\.ncbi\.nlm\.nih\.gov|cdc\.gov|who\.int|wikipedia\.org|en\.wikipedia\.org|json-schema\.org|www\.w3\.org|w3\.org|schema\.org|sentry\.io|revenuecat\.com|posthog\.com|auth\.expo\.io|example\.com|example\.org|example\.test|localhost)$/i;
const IMPORT_PATH_PATTERNS = [
  { code: "greenroom-session-file", pattern: /greenroom-session(?:\.json)?|install-session/i, why: "a session file written into the app container for the app to import" },
  { code: "in-app-session-importer", pattern: /importGreenroomSession|SessionBootstrap|GREENROOM_QA|greenroomSession|importSession\s*\(|injectSession|seedSession/, why: "an in-app importer compiled into a test build" },
  { code: "keychain-writer-in-repo", pattern: /SecItemAdd|kSecClassGenericPassword|security\s+add-generic-password|simctl\s+keychain/, why: "a Keychain writer kept in the repository; Greenroom writes the Keychain from outside the app now" },
  { code: "launch-argument-session", pattern: /ProcessInfo\.processInfo\.(arguments|environment)|launchArguments|SIMCTL_CHILD_|simctl\s+launch[^\n]*--env|CommandLine\.arguments/, why: "a launch argument or environment read that could carry a session" },
  { code: "url-scheme-token", pattern: /(getInitialURL|openURL|Linking\.addEventListener|handleOpenURL|onOpenURL)[\s\S]{0,300}?(token|session|refresh)/i, why: "a URL scheme handler near token or session handling" },
  { code: "debug-session-endpoint", pattern: /\/(debug|test|qa|greenroom)\/(session|auth|login|token)/i, why: "a debug endpoint that hands out or accepts a session" },
  { code: "dev-sign-in-bypass", pattern: /__DEV__[^\n]{0,120}(signIn|completeSignIn|setSession|login)|(fixture|bypass|fake|mock)[- _]?(sign[- ]?in|login|session|auth)/i, why: "a development sign-in bypass; confirm it is not compiled into the walked build" },
];

function readPackage(root, projectRoot) {
  const pkg = readJson(path.join(root, projectRoot, "package.json"));
  const deps = pkg ? { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) } : {};
  return { pkg, deps };
}

function findProjectRoot(root) {
  if (exists(path.join(root, "package.json")) || walk(root, { extensions: /\.(xcodeproj|xcworkspace)$/, limit: 200 }).length) return ".";
  for (const candidate of ["apps/web", "apps/mobile", "app", "web", "mobile", "client", "frontend", "packages/app", "packages/web"]) {
    if (exists(path.join(root, candidate, "package.json"))) return candidate;
  }
  return ".";
}

function detectFramework(root, projectRoot, deps, files) {
  const has = (name) => Object.prototype.hasOwnProperty.call(deps, name);
  const prefix = projectRoot === "." ? "" : `${projectRoot}/`;
  const xcode = files.filter((file) => /\.(xcodeproj|xcworkspace)$/.test(file) && !file.includes("/Pods/"));
  if (has("expo") || has("expo-router")) return { framework: "expo", platform: "ios" };
  if (has("react-native")) return { framework: "react-native", platform: "ios" };
  if (has("next")) return { framework: "next", platform: "web" };
  if (has("vite")) return { framework: "vite", platform: "web" };
  if (Object.keys(deps).length) return { framework: "custom-web", platform: "web" };
  const swift = files.some((file) => file.startsWith(prefix) && file.endsWith(".swift"));
  if (swift || xcode.length) return { framework: "swiftui", platform: "ios" };
  if (files.some((file) => file.endsWith("index.html"))) return { framework: "custom-web", platform: "web" };
  return { framework: "unknown", platform: "web" };
}

function expoRouteId(relPath) {
  const segments = relPath.replace(/\.(tsx?|jsx?|mjs)$/, "").split("/");
  const kept = segments.map((segment) => segment.replace(/^\[\.\.\.(.+)\]$/, "*$1").replace(/^\[(.+)\]$/, ":$1"));
  if (kept[kept.length - 1] === "index") kept.pop();
  return `/${kept.join("/")}`;
}

const MODULE_EXTENSIONS = ["", ".tsx", ".ts", ".jsx", ".js", ".mjs", "/index.tsx", "/index.ts", "/index.jsx", "/index.js"];
function resolveModulePath(base, fileSet) {
  for (const extension of MODULE_EXTENSIONS) { const candidate = `${base}${extension}`; if (fileSet.has(candidate)) return candidate; }
  return null;
}
function resolveImport(fromFile, specifier, files) {
  if (!specifier.startsWith(".")) return null;
  return resolveModulePath(path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier)), files instanceof Set ? files : new Set(files));
}

// Import aliases: tsconfig/jsconfig `paths` (with `baseUrl`), Expo's base
// tsconfig (`@/*` -> the project root), and babel module-resolver `alias`.
// Read once per project; every alias maps a specifier prefix to directories.
function loadAliases(root, projectRoot) {
  const prefix = projectRoot === "." ? "" : `${projectRoot}/`;
  const aliases = [];
  const stripJsonComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1");
  for (const name of ["tsconfig.json", "jsconfig.json"]) {
    const text = readText(path.join(root, projectRoot, name)); if (!text) continue;
    let json; try { json = JSON.parse(stripJsonComments(text)); } catch { continue; }
    const baseUrl = json?.compilerOptions?.baseUrl ?? ".";
    for (const [pattern, targets] of Object.entries(json?.compilerOptions?.paths ?? {})) {
      aliases.push({ prefix: pattern.replace(/\*$/, ""), exact: !pattern.endsWith("*"), targets: (Array.isArray(targets) ? targets : [targets]).map((target) => path.posix.normalize(path.posix.join(prefix, baseUrl, String(target).replace(/\*$/, "")))) });
    }
    if (/expo\/tsconfig\.base/.test(json?.extends ?? "") && !aliases.some((alias) => alias.prefix === "@/")) aliases.push({ prefix: "@/", exact: false, targets: [prefix || "."] });
  }
  for (const name of ["babel.config.js", "babel.config.cjs", ".babelrc", ".babelrc.js"]) {
    const text = readText(path.join(root, projectRoot, name)); if (!text) continue;
    const block = text.match(/alias\s*:\s*\{([^}]*)\}/)?.[1] ?? "";
    for (const match of block.matchAll(/["'`]([^"'`]+)["'`]\s*:\s*["'`]([^"'`]+)["'`]/g)) aliases.push({ prefix: match[1], exact: !match[1].endsWith("/"), targets: [path.posix.normalize(path.posix.join(prefix, match[2]))] });
  }
  return aliases;
}

const IMPORT_SPECIFIER = /(?:^|\n)\s*(?:import|export)\s+(?:[^"'`;]*?\s+from\s+)?["'`]([^"'`\n]+)["'`]|\brequire\(\s*["'`]([^"'`\n]+)["'`]\s*\)|\bimport\(\s*["'`]([^"'`\n]+)["'`]\s*\)/g;
function importsOf(text) {
  return [...text.matchAll(IMPORT_SPECIFIER)].map((match) => match[1] ?? match[2] ?? match[3]).filter(Boolean);
}

function resolveSpecifier(fromFile, specifier, fileSet, aliases, prefix) {
  if (specifier.startsWith(".")) return resolveImport(fromFile, specifier, fileSet);
  for (const alias of aliases) {
    if (alias.exact ? specifier !== alias.prefix && !specifier.startsWith(`${alias.prefix}/`) : !specifier.startsWith(alias.prefix)) continue;
    const rest = alias.exact ? specifier.slice(alias.prefix.length).replace(/^\//, "") : specifier.slice(alias.prefix.length);
    for (const target of alias.targets) { const found = resolveModulePath(path.posix.normalize(path.posix.join(target, rest)), fileSet); if (found) return found; }
  }
  // A bare path that exists in the tree (tsconfig baseUrl ".") is a project file, not a package.
  return /^(src|app|lib|components|features|screens|Sources)\//.test(specifier) ? resolveModulePath(path.posix.normalize(`${prefix}${specifier}`), fileSet) : null;
}

// Every project file a source file reaches through its imports (transitively,
// bounded), excluding tests and stories. This is what a screen depends on,
// so it is what a state's `sources` should list and what `sharedSources`
// is derived from (the files every route reaches).
function importClosure(root, file, { fileSet, aliases, prefix, texts, limit = 400 }) {
  const seen = new Set();
  const queue = [file];
  while (queue.length && seen.size < limit) {
    const current = queue.shift();
    if (seen.has(current)) continue;
    seen.add(current);
    const text = texts.get(current) ?? readText(path.join(root, current)) ?? "";
    texts.set(current, text);
    for (const specifier of importsOf(text)) {
      const resolved = resolveSpecifier(current, specifier, fileSet, aliases, prefix);
      if (resolved && !seen.has(resolved) && /\.(tsx?|jsx?|mjs)$/.test(resolved) && !/\.(test|spec|stories)\./.test(resolved)) queue.push(resolved);
    }
  }
  seen.delete(file);
  return [...seen];
}

// A route file that only redirects (`<Redirect href=... />` and no other
// element) is not a screen: it belongs in sharedSources, because changing
// where it sends users affects every entry.
function isRedirectOnly(text) {
  if (!/<Redirect\b/.test(text)) return false;
  const body = text.replace(/^\s*import[^\n]*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const elements = [...body.matchAll(/<([A-Z][A-Za-z0-9.]*)\b/g)].map((match) => match[1]).filter((name) => name !== "Redirect");
  return elements.length === 0;
}

function detectRouter(root, projectRoot, framework, deps, files) {
  const prefix = projectRoot === "." ? "" : `${projectRoot}/`;
  const routes = [];
  const layouts = [];
  if (framework === "expo" && deps["expo-router"]) {
    const appDir = `${prefix}app/`;
    for (const file of files) {
      if (!file.startsWith(appDir) || !/\.(tsx?|jsx?)$/.test(file) || /\.(test|spec|stories)\./.test(file)) continue;
      const rel = file.slice(appDir.length);
      const base = path.posix.basename(rel);
      const dir = path.posix.dirname(rel) === "." ? "" : path.posix.dirname(rel);
      if (base.startsWith("_layout.")) { layouts.push({ file, dir, text: readText(path.join(root, file)) ?? "" }); continue; }
      if (base.startsWith("+") || base.startsWith("_") || base.startsWith(".")) continue;
      routes.push({ id: expoRouteId(rel), file, dir, redirectOnly: isRedirectOnly(readText(path.join(root, file)) ?? "") });
    }
    return { routerKind: "expo-router", graphPaths: [`${prefix}app`], routes, layouts };
  }
  if ((framework === "expo" || framework === "react-native") && Object.keys(deps).some((name) => name.startsWith("@react-navigation/"))) {
    const candidates = files.filter((file) => file.startsWith(prefix) && /\.(tsx?|jsx?)$/.test(file)).map((file) => ({ file, text: readText(path.join(root, file)) ?? "" })).filter(({ text }) => /<(?:\w+\.)?Screen\s+[^>]*\bname\s*=/.test(text) && /create(?:Native)?(?:Stack|BottomTab|Drawer|MaterialTopTab)Navigator/.test(text));
    candidates.sort((a, b) => (b.text.match(/<(?:\w+\.)?Screen\s/g)?.length ?? 0) - (a.text.match(/<(?:\w+\.)?Screen\s/g)?.length ?? 0));
    const graph = candidates[0];
    if (graph) {
      for (const match of graph.text.matchAll(/<(?:\w+\.)?Screen\s+[^>]*\bname\s*=\s*["'`]([^"'`]+)["'`](?:[^>]*\bcomponent\s*=\s*\{?\s*([A-Za-z0-9_]+)\s*\}?)?/g)) {
        const component = match[2];
        const importMatch = component && graph.text.match(new RegExp(`import\\s+(?:\\{[^}]*\\b${component}\\b[^}]*\\}|${component})\\s+from\\s+["']([^"']+)["']`));
        const source = importMatch ? resolveImport(graph.file, importMatch[1], files) : null;
        routes.push({ id: match[1], file: source ?? graph.file, screen: component ?? match[1], dir: "" });
      }
      return { routerKind: "react-navigation", graphPaths: [graph.file], routes, layouts: [] };
    }
  }
  if (framework === "swiftui") {
    const swiftFiles = files.filter((file) => file.startsWith(prefix) && file.endsWith(".swift") && !/Tests?\//.test(file));
    const appFile = swiftFiles.find((file) => /@main/.test(readText(path.join(root, file)) ?? ""));
    const sourceRoot = appFile ? path.posix.dirname(appFile) : (swiftFiles[0] ? path.posix.dirname(swiftFiles[0]) : `${prefix}Sources`);
    for (const file of swiftFiles) {
      const text = readText(path.join(root, file)) ?? "";
      for (const match of text.matchAll(/struct\s+([A-Z][A-Za-z0-9_]*(?:View|Screen|Page))\s*:\s*(?:some\s+)?View\b/g)) routes.push({ id: match[1].replace(/View$/, "").replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase(), file, screen: match[1], dir: "" });
    }
    return { routerKind: "swiftui", graphPaths: [sourceRoot], routes, layouts: [] };
  }
  if (framework === "next") {
    for (const file of files) {
      const match = file.match(new RegExp(`^${escapeRegExp(prefix)}(?:src/)?app/(.*?)page\\.(tsx?|jsx?|mdx?)$`));
      if (!match) continue;
      const route = `/${match[1].split("/").filter((segment) => segment && !/^\(.*\)$/.test(segment)).join("/")}`;
      routes.push({ id: route, file, screen: null, dir: "" });
    }
    if (routes.length) return { routerKind: null, graphPaths: null, routes, layouts: [] };
  }
  if (framework === "vite" || framework === "custom-web" || framework === "next") {
    for (const file of files) {
      const match = file.match(new RegExp(`^${escapeRegExp(prefix)}src/(pages|screens|views|routes)/([^/]+?)(?:/index)?\\.(tsx?|jsx?|vue|svelte)$`));
      if (!match || /\.(test|spec|stories)\./.test(file)) continue;
      routes.push({ id: match[2].replace(/([a-z0-9])([A-Z])/g, "$1-$2").toLowerCase(), file, screen: match[2], dir: "" });
    }
    // hash-spa: one file defining a `views` object (the harness's own extractor's shape).
    const views = files.find((file) => file.startsWith(prefix) && /\.(js|mjs|ts)$/.test(file) && /(?:const|let|var|export\s+const)\s+views\s*=\s*\{/.test(readText(path.join(root, file)) ?? ""));
    if (views) return { routerKind: "hash-spa", graphPaths: [views], routes, layouts: [] };
  }
  return { routerKind: null, graphPaths: null, routes, layouts: [] };
}

function gatherHosts(root, projectRoot, deps, files) {
  const prefix = projectRoot === "." ? "" : `${projectRoot}/`;
  const literal = new Map();
  const envKeys = new Map();
  const keyEnv = new Map();
  const configHosts = [];
  for (const file of files) {
    if (!file.startsWith(prefix) || NOT_THE_APP.test(file.slice(prefix.length)) || !SOURCE_EXT.test(file) || /(^|\/)(package-lock|yarn|pnpm-lock|Podfile)\.(json|lock)$/.test(file) || file.endsWith(".lock") || /\.(test|spec)\./.test(file)) continue;
    const text = readText(path.join(root, file)); if (text === null || text.length > 2_000_000) continue;
    for (const match of text.matchAll(/https?:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+)(?::\d+)?/gi)) {
      const host = match[1].toLowerCase();
      if (!literal.has(host)) literal.set(host, new Set());
      literal.get(host).add(file);
    }
    for (const match of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]*(?:URL|HOST|HOSTNAME|ENDPOINT|DSN|ORIGIN|DOMAIN|BASE)[A-Z0-9_]*)/g)) {
      if (!envKeys.has(match[1])) envKeys.set(match[1], new Set());
      envKeys.get(match[1]).add(file);
    }
    // SDK keys the build reads (`process.env.*_KEY`, `*_API_KEY`, `*_SDK_KEY`,
    // `*_TOKEN`): an SDK that refuses to start without one needs a TEST
    // project's PUBLIC key in prepare; a private key never goes there.
    for (const match of text.matchAll(/process\.env\.([A-Z][A-Z0-9_]*(?:_KEY|_TOKEN|_APP_ID|_CLIENT_ID)(?:_[A-Z0-9_]+)?)\b/g)) {
      if (/(URL|HOST|DSN)/.test(match[1])) continue;
      if (!keyEnv.has(match[1])) keyEnv.set(match[1], new Set());
      keyEnv.get(match[1]).add(file);
    }
  }
  // Build-profile environments (eas.json, .env.example) name the isolated backend candidates.
  const eas = readJson(path.join(root, projectRoot, "eas.json"));
  for (const [profile, config] of Object.entries(eas?.build ?? {})) for (const [key, value] of Object.entries(config?.env ?? {})) {
    const host = String(value).match(/^https?:\/\/([^/:]+)/)?.[1]; if (host) configHosts.push({ host, from: `eas.json build.${profile}.env.${key}` });
  }
  for (const envFile of [".env.example", ".env.sample", ".env.test.example", ".env.staging.example"]) {
    const text = readText(path.join(root, projectRoot, envFile)); if (!text) continue;
    for (const line of text.split("\n")) { const match = line.match(/^([A-Z0-9_]+)\s*=\s*"?https?:\/\/([^/:"\s]+)/); if (match) configHosts.push({ host: match[2], from: `${envFile} ${match[1]}` }); }
  }
  const sdk = [];
  for (const entry of KNOWN_SDK_HOSTS) for (const name of Object.keys(deps)) if (entry.dependency.test(name)) sdk.push({ dependency: name, hosts: entry.hosts, note: entry.note });
  const fonts = [...literal.keys()].filter((host) => /fonts\.(googleapis|gstatic)\.com$/.test(host));
  const web = [...literal.keys()].filter((host) => /(cdn|static|assets|media|img|images)\./.test(host));
  const classified = [...literal.entries()].map(([host, fileSet]) => ({ host, files: [...fileSet].slice(0, 6), count: fileSet.size, kind: /^(localhost|127\.0\.0\.1|0\.0\.0\.0)$/.test(host) ? "local" : LINK_ONLY_HOSTS.test(host) ? "probably-a-link" : fonts.includes(host) ? "font-cdn" : web.includes(host) ? "asset-cdn" : "api-or-service" })).sort((a, b) => b.count - a.count);
  const sdkKeys = [...keyEnv.entries()].map(([key, fileSet]) => ({ key, files: [...fileSet].slice(0, 4), kind: PRIVATE_KEY_NAME.test(key) ? "private-looking" : PUBLIC_SDK_KEY_NAME.test(key) ? "public-sdk-key" : "unknown" }));
  return { literal: classified, envKeys: [...envKeys.entries()].map(([key, fileSet]) => ({ key, files: [...fileSet].slice(0, 4) })), sdkKeys, sdk, configHosts };
}
// Public SDK keys (publishable by design: they ship inside the app binary)
// versus anything that is a credential. Only the first kind may be exported
// in prepare, and only a TEST project's.
const PUBLIC_SDK_KEY_NAME = /(REVENUECAT|PURCHASES|POSTHOG|AMPLITUDE|MIXPANEL|SEGMENT_WRITE|STRIPE_PUBLISHABLE|MAPBOX|GOOGLE_MAPS|MAPS_API|SUPABASE_ANON|FIREBASE|ALGOLIA_SEARCH|INTERCOM_APP|ONESIGNAL_APP|BRANCH_KEY|ADJUST_APP|SENTRY_DSN|PUBLIC)/;
const PRIVATE_KEY_NAME = /(SECRET|PRIVATE|SERVICE_ROLE|SERVER_KEY|ADMIN|SIGNING|WEBHOOK|DATABASE|DB_|NEXTAUTH|JWT|ACCESS_TOKEN|REFRESH_TOKEN|AUTH_TOKEN|SESSION)/;
// One candidate per key family (EXPO_PUBLIC_ prefix and build-profile
// suffixes folded), for the platform being onboarded, public-looking only.
export function candidateSdkKeys(sdkKeys, platform) {
  const families = new Map();
  for (const entry of sdkKeys.filter((item) => item.kind === "public-sdk-key")) {
    if (platform === "ios" && /ANDROID/.test(entry.key)) continue;
    const family = entry.key.replace(/^EXPO_PUBLIC_/, "").replace(/_(DEVELOPMENT|DEV|PREVIEW|BETA|PRODUCTION|PROD|STAGING|TEST)$/, "");
    const current = families.get(family);
    if (!current || entry.key.length < current.length) families.set(family, entry.key);
  }
  return [...families.values()].sort().slice(0, 6);
}

function detectAuth(root, projectRoot, deps, files, router) {
  const prefix = projectRoot === "." ? "" : `${projectRoot}/`;
  const signals = [];
  const keys = new Set();
  let service = null; let kind = null; let requireAuthentication = false;
  const sources = files.filter((file) => file.startsWith(prefix) && /\.(tsx?|jsx?|swift|m|mm)$/.test(file) && !/\.(test|spec)\./.test(file));
  const texts = new Map(sources.map((file) => [file, readText(path.join(root, file)) ?? ""]));
  if (deps["expo-secure-store"]) {
    kind = "expo-secure-store"; service = "app:no-auth";
    for (const [file, text] of texts) {
      if (!/expo-secure-store|SecureStore|secureStorage|SecureItemAsync/i.test(text)) continue;
      const serviceMatch = text.match(/keychainService\s*:\s*["'`]([^"'`]+)["'`]/); if (serviceMatch) { service = `${serviceMatch[1]}:no-auth`; signals.push({ file, signal: `keychainService "${serviceMatch[1]}"` }); }
      if (/requireAuthentication\s*:\s*true/.test(text)) { requireAuthentication = true; signals.push({ file, signal: "requireAuthentication: true (not importable)" }); }
      const constants = new Map([...text.matchAll(/(?:const|let|var)\s+([A-Z][A-Z0-9_]*)\s*=\s*["'`]([^"'`]+)["'`]/g)].map((match) => [match[1], match[2]]));
      for (const match of text.matchAll(/\b\w*(?:set|get|delete)(?:Secure)?ItemAsync\s*\(\s*([A-Za-z_][A-Za-z0-9_.]*|["'`][^"'`]+["'`])/g)) {
        const raw = match[1]; const value = /^["'`]/.test(raw) ? raw.slice(1, -1) : constants.get(raw) ?? null;
        if (value) keys.add(value);
        else if (/^[A-Z][A-Z0-9_]*$/.test(raw)) signals.push({ file, signal: `key constant ${raw} defined elsewhere` });
      }
      for (const [name, value] of constants) if (/(TOKEN|SESSION|AUTH|REFRESH|CREDENTIAL)/.test(name) && /(KEY|STORAGE)/.test(name)) keys.add(value);
    }
    // Only the session's own keys are import accounts; a device id or a
    // database key is not a session. The refresh token comes first: an app
    // that refreshes on launch needs only that one.
    const sessionKeys = [...keys].filter((key) => /(refresh|token|session|auth|credential|jwt)/i.test(key) && !/(device|encryption|db_|database|referral|dismiss|promo|onboard|pending)/i.test(key)).sort((a, b) => (/refresh/i.test(b) ? 1 : 0) - (/refresh/i.test(a) ? 1 : 0));
    const other = [...keys].filter((key) => !sessionKeys.includes(key));
    keys.clear(); for (const key of sessionKeys) keys.add(key);
    if (keys.size) signals.push({ file: "(derived)", signal: `session keys in the secure store: ${[...keys].join(", ")}` });
    if (other.length) signals.push({ file: "(derived)", signal: `other secure-store keys, not session accounts: ${other.join(", ")}` });
  }
  if (deps["react-native-keychain"]) {
    kind = kind ?? "keychain";
    for (const [file, text] of texts) for (const match of text.matchAll(/setGenericPassword\s*\(\s*(["'`][^"'`]+["'`]|[A-Za-z_][A-Za-z0-9_]*)[^)]*?(?:service\s*:\s*["'`]([^"'`]+)["'`])?/g)) {
      const account = /^["'`]/.test(match[1]) ? match[1].slice(1, -1) : match[1]; keys.add(account); if (match[2]) service = match[2];
      signals.push({ file, signal: `react-native-keychain account ${account}${match[2] ? ` service ${match[2]}` : ""}` });
    }
  }
  if (!kind) for (const [file, text] of texts) {
    if (!file.endsWith(".swift") || !/SecItemAdd|kSecAttrService/.test(text)) continue;
    kind = "keychain";
    const serviceMatch = text.match(/kSecAttrService[^\n]*?["']([^"']+)["']/); if (serviceMatch) service = serviceMatch[1];
    const accountMatch = text.match(/kSecAttrAccount[^\n]*?["']([^"']+)["']/); if (accountMatch) keys.add(accountMatch[1]);
    signals.push({ file, signal: "native Keychain item" });
  }
  // The sign-in wall: a layout that redirects on an auth flag, or sign-in routes.
  const gatedDirs = [];
  for (const layout of router.layouts ?? []) if (/<Redirect\b/.test(layout.text) && /(isAuthenticated|isSignedIn|isLoggedIn|\bauth\b|\bsession\b|\buser\b)/.test(layout.text)) gatedDirs.push(layout.dir);
  const signInRoutes = (router.routes ?? []).filter((route) => /(sign-?in|login|auth|onboarding|welcome|register|sign-?up)/i.test(route.id)).map((route) => route.id);
  const providers = ["expo-apple-authentication", "@react-native-google-signin/google-signin", "expo-auth-session", "@react-native-firebase/auth", "@clerk/clerk-expo", "@supabase/supabase-js", "react-native-app-auth", "next-auth", "@auth/core", "@clerk/nextjs", "@clerk/clerk-react", "@auth0/auth0-react", "@auth0/nextjs-auth0", "firebase", "@supabase/ssr"].filter((name) => deps[name]);
  // A wall needs a way in: a sign-in route or a provider SDK. A gated layout
  // alone can be an anonymous device account created silently at first launch.
  const signIn = signInRoutes.some((route) => /(sign-?in|login|register|sign-?up)/i.test(route));
  const wall = providers.length > 0 || signIn;
  return { wall, kind, service, accounts: [...keys], requireAuthentication, gatedDirs, signInRoutes, providers, signals };
}

function findImportPaths(root, projectRoot, files) {
  const prefix = projectRoot === "." ? "" : `${projectRoot}/`;
  const findings = [];
  for (const file of files) {
    if (!file.startsWith(prefix) || (!SOURCE_EXT.test(file) && !/\.md$/.test(file))) continue;
    if (file.startsWith(`${prefix}.greenroom/`) || file === `${prefix}${FILES.workflow}` || file.endsWith(".lock") || /(^|\/)package-lock\.json$/.test(file) || /\.(test|spec)\./.test(file)) continue;
    const text = readText(path.join(root, file)); if (text === null || text.length > 2_000_000) continue;
    for (const entry of IMPORT_PATH_PATTERNS) {
      const match = text.match(entry.pattern); if (!match) continue;
      const line = text.slice(0, match.index).split("\n").length;
      findings.push({ file, line, code: entry.code, why: entry.why, excerpt: text.split("\n")[line - 1].trim().slice(0, 160) });
    }
  }
  return findings;
}

function detectBuild(root, projectRoot, framework, deps, files) {
  const prefix = projectRoot === "." ? "" : `${projectRoot}/`;
  const appJson = readJson(path.join(root, projectRoot, "app.json"));
  const expo = appJson?.expo ?? appJson ?? {};
  const gitignore = readText(path.join(root, ".gitignore")) ?? "";
  const iosIgnored = /^\/?ios\/?\s*$/m.test(gitignore);
  const lockfile = files.find((file) => file === `${prefix}ios/Podfile.lock`) ?? files.find((file) => file.startsWith(prefix) && /(^|\/)Podfile\.lock$/.test(file));
  const lockVersion = lockfile ? readText(path.join(root, lockfile))?.match(/^COCOAPODS:\s*(\d+\.\d+\.\d+)\s*$/m)?.[1] ?? null : null;
  const xcworkspace = walk(path.join(root, projectRoot), { extensions: /\.xcworkspace$/, limit: 50 }).map((file) => `${prefix}${file}`).find((file) => !file.includes(".xcodeproj/")) ?? null;
  const xcodeproj = walk(path.join(root, projectRoot), { extensions: /\.xcodeproj$/, limit: 50 }).map((file) => `${prefix}${file}`).find(() => true) ?? null;
  const name = expo.name?.replace(/[^A-Za-z0-9]/g, "") || (xcworkspace ?? xcodeproj ?? "").split("/").pop()?.replace(/\.(xcworkspace|xcodeproj)$/, "") || null;
  const bundleId = expo.ios?.bundleIdentifier ?? null;
  const sentry = Boolean(deps["@sentry/react-native"] || deps["sentry-expo"]);
  const pkgScripts = readJson(path.join(root, projectRoot, "package.json"))?.scripts ?? {};
  const build = pkgScripts.build ?? null;
  const viteConfig = ["vite.config.ts", "vite.config.js", "vite.config.mjs"].map((file) => path.join(root, projectRoot, file)).find(exists);
  const outputDir = framework === "next" ? ".next" : build?.match(/--outDir\s+(\S+)/)?.[1] ?? (viteConfig ? readText(viteConfig)?.match(/outDir\s*:\s*["'`]([^"'`]+)["'`]/)?.[1] ?? "dist" : "dist");
  return { appName: name, bundleId, scheme: name, xcworkspace, xcodeproj, iosIgnored, lockfile: lockfile ?? null, cocoapodsVersion: lockVersion, sentry, buildScript: build, outputDir, hasBuildSimulatorScript: exists(path.join(root, projectRoot, "scripts/build-simulator.sh")) };
}

function expoSlug(root, projectRoot) { const appJson = readJson(path.join(root, projectRoot, "app.json")); return appJson?.expo?.slug ?? appJson?.slug ?? null; }

// A route is "listed" by an id or a trailing-* prefix (the --exclude and
// --authenticated syntax).
const routeListed = (route, ids) => ids.some((id) => id === route.id || (id.endsWith("*") && route.id.startsWith(id.slice(0, -1))));
// What may precede a route literal for it to count as in-app navigation.
const NAVIGATION_PREFIX = String.raw`(?:\b(?:push|replace|navigate|redirect|dismissTo|prefetch)\s*\(\s*(?:\{[^}]*?pathname\s*:\s*)?|\bhref\s*[=:]\s*\{?\s*|\bpathname\s*:\s*|\bto\s*[=:]\s*\{?\s*|\binitialRouteName\s*[=:]\s*\{?\s*)`;

export function detect(root, { projectRoot: forcedRoot = null, exclude = [] } = {}) {
  root = path.resolve(root);
  if (!exists(root)) throw new Error(`${root} does not exist`);
  const files = walk(root);
  const projectRoot = forcedRoot ?? findProjectRoot(root);
  const { pkg, deps } = readPackage(root, projectRoot);
  const { framework, platform } = detectFramework(root, projectRoot, deps, files);
  const router = detectRouter(root, projectRoot, framework, deps, files);
  const hosts = gatherHosts(root, projectRoot, deps, files);
  const auth = detectAuth(root, projectRoot, deps, files, router);
  const importPaths = findImportPaths(root, projectRoot, files);
  const build = detectBuild(root, projectRoot, framework, deps, files);
  const existing = Object.fromEntries(Object.entries(FILES).map(([key, file]) => [key, exists(path.join(root, file))]));
  const prefix = projectRoot === "." ? "" : `${projectRoot}/`;
  const graph = sourceGraph(root, prefix, files, router, auth, { exclude });
  const slug = (pkg?.name ?? expoSlug(root, projectRoot) ?? path.basename(root)).replace(/^@[^/]+\//, "").toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 64);
  return { root, projectRoot, framework, platform, packageName: pkg?.name ?? null, suggestedSlug: SLUG.test(slug) ? slug : "my-app", router: { routerKind: router.routerKind, graphPaths: router.graphPaths, routes: router.routes.map(({ id, file, screen, dir, redirectOnly }) => ({ id, file, screen: screen ?? null, dir, redirectOnly: Boolean(redirectOnly), sources: graph.sources.get(file) ?? [], authenticated: graph.inferred.has(id) ? "inferred" : null, inbound: graph.inbound.get(id) ?? null })), layouts: (router.layouts ?? []).map((layout) => layout.file) }, sharedSources: graph.sharedSources, excluded: exclude, auth: { ...auth, inferredAuthenticated: [...graph.inferred.entries()].map(([id, from]) => ({ id, referencedFrom: from })) }, hosts, importPaths, build, existing, fileCount: files.length };
}

// The screen graph from imports: what each route file reaches (its
// `sources`), what every kept route reaches (`sharedSources`, with the
// layouts and redirect-only routes), which routes outside a gated layout are
// reachable only from gated screens (an authenticated start, inferred), and
// which routes no in-app navigation reaches at all (deep links, debug
// screens: `inbound` "none").
function sourceGraph(root, prefix, files, router, auth, { exclude = [] } = {}) {
  const fileSet = new Set(files);
  const aliases = loadAliases(root, prefix ? prefix.slice(0, -1) : ".");
  const texts = new Map();
  const routes = router.routes ?? [];
  const layoutEntries = router.layouts ?? [];
  const layouts = layoutEntries.map((layout) => layout.file);
  const routeFiles = new Set(routes.map((route) => route.file));
  const closureOf = new Map();
  const closure = (file) => { if (!closureOf.has(file)) closureOf.set(file, importClosure(root, file, { fileSet, aliases, prefix, texts })); return closureOf.get(file); };
  // Files reached by a route, excluding the router's own route and layout
  // files (a screen that imports another screen's file still owns its own).
  const own = (file) => closure(file).filter((entry) => !routeFiles.has(entry) && !layouts.includes(entry));
  // The intersection is over the screens the contract keeps: an excluded
  // debug route that imports only a database helper must not stop the theme
  // file every kept screen imports from being shared.
  const screens = routes.filter((route) => !route.redirectOnly && !routeListed(route, exclude));
  let common = null;
  for (const route of screens) { const set = new Set(own(route.file)); common = common === null ? set : new Set([...common].filter((entry) => set.has(entry))); }
  // sharedSources = layouts + redirect-only routes + what EVERY kept screen
  // imports, plus theme/style directories, design-token files (`theme.ts`
  // wherever it lives) and global stylesheets (which imports cannot see: CSS,
  // design tokens). Never a components directory: feature components live
  // there, and a change to one must scope to the screens that use it.
  const themeDirs = ["src/theme", "src/styles", "src/design", "src/design-system", "app/theme", "styles", "theme", "Sources/Theme", "Sources/DesignSystem"].map((dir) => `${prefix}${dir}`).filter((dir) => files.some((file) => file.startsWith(`${dir}/`))).map((dir) => `${dir}/**`);
  const themeFiles = files.filter((file) => file.startsWith(prefix) && /^(?:src|app|lib|Sources)\/(?:[^/]+\/){0,3}(?:theme|tokens|design-tokens|colors)\.(?:tsx?|jsx?|json)$/.test(file.slice(prefix.length)) && !routeFiles.has(file) && !themeDirs.some((dir) => matchesGlob(file, dir)));
  const globalFiles = ["tailwind.config.js", "tailwind.config.ts", "src/index.css", "src/globals.css", "app/globals.css"].map((file) => `${prefix}${file}`).filter((file) => fileSet.has(file));
  const shared = uniq([...layouts, ...routes.filter((route) => route.redirectOnly).map((route) => route.file), ...(screens.length >= 2 && common ? [...common].sort() : []), ...themeDirs, ...themeFiles.sort(), ...globalFiles]);
  const sharedSet = new Set(shared);
  const sources = new Map();
  for (const route of routes) sources.set(route.file, uniq([route.file, ...own(route.file).filter((entry) => !sharedSet.has(entry)).sort()]));

  // Authenticated-by-reachability: a route not under a gated layout whose
  // every reference (`router.push("/session")`, `href="/upgrade"`,
  // `pathname: "/block/[id]"`) comes from gated screens or files only they
  // reach. Files an explicitly signed-out screen (sign-in, onboarding, a
  // redirect, a low-value route) or the root layout also reaches do not
  // count as gated-only.
  const inferred = new Map();
  const gatedDirs = auth?.gatedDirs ?? [];
  const isGatedDir = (route) => gatedDirs.some((dir) => dir === "" ? false : (route.dir === dir || route.dir?.startsWith(`${dir}/`)));
  const signedOutRoute = (route) => (auth?.signInRoutes ?? []).includes(route.id) || route.redirectOnly || LOW_VALUE_ROUTE.test(route.id);
  const textOf = (file) => { if (!texts.has(file)) texts.set(file, readText(path.join(root, file)) ?? ""); return texts.get(file); };
  const sourceFiles = files.filter((file) => file.startsWith(prefix) && /\.(tsx?|jsx?|mjs)$/.test(file) && !/\.(test|spec|stories)\./.test(file) && !NOT_THE_APP.test(file.slice(prefix.length)));
  // A reference is a navigation, not any string that happens to hold the
  // path: `router.push("/session")`, `router.replace({ pathname: "/block/[id]" })`,
  // `<Link href="/upgrade">`, `<Redirect href={...}>`, `navigate("/x")`, `to="/x"`.
  // A share-URL builder that normalises "/invite/" is none of these, and a
  // route only such strings mention has no in-app navigation.
  const referencePattern = (id) => {
    const staticPart = id.includes(":") || id.includes("*") ? id.slice(0, id.search(/[:*]/)) : id;
    const groupless = staticPart.replace(/\/\([^)]*\)/g, "");
    const alternatives = uniq([staticPart, groupless]).filter(Boolean).map(escapeRegExp).join("|");
    return new RegExp(`${NAVIGATION_PREFIX}["'\`](?:${alternatives})(?:["'\`?]|\\$\\{|\\[)`);
  };
  // Inbound navigation: "entry" for the root route, "tabs" for a screen a
  // tab bar shows (its directory's layout, or its parent's for an index
  // route, renders <Tabs> / <NativeTabs>), "navigation" when another source
  // file names the route (router.push, href, Link), "none" otherwise: a deep
  // link, a debug screen, or a route reached by a computed string the scan
  // cannot see. The report marks "none" so curation can drop them
  // deliberately; nothing is dropped automatically.
  const inbound = new Map();
  if (router.routerKind === "expo-router") {
    const layoutText = (dir) => layoutEntries.find((layout) => layout.dir === dir)?.text ?? "";
    const tabLayout = (dir) => /<(?:Native)?Tabs\b|\bTabs\.Screen\b|createBottomTabNavigator/.test(layoutText(dir));
    for (const route of routes) {
      if (route.redirectOnly) continue;
      const isIndex = /(^|\/)index\.[jt]sx?$/.test(route.file);
      const parent = route.dir.includes("/") ? route.dir.slice(0, route.dir.lastIndexOf("/")) : "";
      if (route.id === "/") inbound.set(route.id, "entry");
      else if (tabLayout(route.dir) || (isIndex && route.dir && tabLayout(parent))) inbound.set(route.id, "tabs");
      else { const pattern = referencePattern(route.id); inbound.set(route.id, sourceFiles.some((file) => file !== route.file && pattern.test(textOf(file))) ? "navigation" : "none"); }
    }
  }
  if (gatedDirs.some((dir) => dir !== "") && routes.length) {
    const gatedLayouts = layouts.filter((file) => gatedDirs.some((dir) => dir && file.startsWith(`${prefix}app/${dir}/`)));
    const signedOutFiles = new Set(routes.filter(signedOutRoute).flatMap((route) => [route.file, ...closure(route.file)]));
    for (const layout of layouts.filter((file) => !gatedLayouts.includes(file))) for (const entry of [layout, ...closure(layout)]) signedOutFiles.add(entry);
    let gatedFiles = new Set(routes.filter(isGatedDir).flatMap((route) => [route.file, ...closure(route.file)]).concat(gatedLayouts));
    for (let round = 0; round < 4; round += 1) {
      let changed = false;
      for (const route of routes) {
        if (isGatedDir(route) || signedOutRoute(route) || inferred.has(route.id)) continue;
        const pattern = referencePattern(route.id);
        const refs = sourceFiles.filter((file) => file !== route.file && pattern.test(textOf(file)));
        if (!refs.length) continue;
        const gatedOnly = refs.every((file) => gatedFiles.has(file) && !signedOutFiles.has(file));
        if (!gatedOnly) continue;
        inferred.set(route.id, refs.slice(0, 6));
        for (const entry of [route.file, ...closure(route.file)]) gatedFiles.add(entry);
        changed = true;
      }
      if (!changed) break;
    }
  }
  return { sources, sharedSources: shared, inferred, inbound };
}

// ---------------------------------------------------------------- drafting
// The paste-ready workflow, built the way packages/production/src/setup.js
// builds it (same lines, same comments) so a plain draft is byte-identical to
// the product's own download; the Expo, bare React Native and Xcode prepare
// recipes and the `secrets:` block are this script's additions.
function workflowInputs({ platform, framework, projectRoot, slug, bundleId, appName, device, allowedHosts, prepare, artifactPath, previewUrl, auth }) {
  const root = projectRoot ?? ".";
  const cd = root === "." ? [] : [`  cd ${root}`];
  const prefix = root === "." ? "" : `${root}/`;
  // Quote scalar-looking slugs so GitHub always receives a string.
  const appId = /^[0-9]|^(true|false|null)$/.test(slug) ? JSON.stringify(slug) : slug;
  const mint = auth?.source === "prepare" ? [
    "  # Supply a test-only issuer that writes only the session JSON to stdout.",
    "  umask 077",
    '  node scripts/greenroom-session.mjs > "$GREENROOM_SESSION_FILE"',
    '  chmod 600 "$GREENROOM_SESSION_FILE"',
  ] : [];
  if (platform === "web") {
    if (previewUrl) return ["platform: web", `app-id: ${appId}`,
      ...(mint.length ? ["prepare: |", ...cd, ...mint] : []),
      `target-url: ${previewUrl}`, "# Hashes the checkout. Verify the preview serves this PR.", "artifact-path: ."];
    const next = framework === "next";
    const serve = next ? "  npm run start -- --hostname 127.0.0.1 --port 4173 > serve.log 2>&1 &" : `  npx --yes serve@14.2.4 -l 4173 -s ${artifactPath ?? "dist"} > serve.log 2>&1 &`;
    return ["platform: web", `app-id: ${appId}`, "# Review build commands and test-environment variables before merging.", "prepare: |", ...cd, ...(prepare ?? ["  npm ci && npm run build", serve]),
      `  for i in $(seq 1 30); do curl -sf ${WEB_PREVIEW_URL} >/dev/null && break; sleep 1; done`, `  curl -fsS ${WEB_PREVIEW_URL} >/dev/null`, ...mint,
      `target-url: ${WEB_PREVIEW_URL}`, `artifact-path: ${prefix}${artifactPath ?? (next ? ".next" : "dist")}`];
  }
  return ["platform: ios", "runs-on: macos-26", `app-id: ${appId}`, `app: ${bundleId ?? "REPLACE_WITH_TEST_BUNDLE_ID"}`, `device: ${device ?? "Greenroom QA"}`,
    "# Required: supply a simulator build script for your Xcode or Expo project.", "prepare: |", ...cd, ...(prepare ?? ["  ./scripts/build-simulator.sh"]), ...mint,
    `artifact-path: ${prefix}${artifactPath ?? `build/${appName ?? "REPLACE_WITH_APP_NAME"}.app`}`, `allowed-hosts: ${allowedHosts?.length ? allowedHosts.join(",") : "REPLACE_WITH_TEST_BACKEND_HOST"}`];
}

const indent = (lines, spaces) => lines.map((line) => " ".repeat(spaces) + line).join("\n");

export function workflowYaml(options) {
  const secrets = options.auth?.mechanism === "session_import" && options.auth.source !== "prepare" ? `\n    # The disposable session for a signed-in start (auth.mechanism session_import).\n    # The value lives only in the repository secret; the manifest names it.\n    secrets:\n      session: \${{ secrets.${options.auth.secret} }}` : "";
  return `name: Greenroom
on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read

jobs:
  greenroom:
    permissions:
      contents: read
      id-token: write
    # Greenroom's reusable workflow, pinned to a reviewed commit. The job is
    # defined there, so a pull request cannot change what it does.
    uses: ${options.uses}
    with:
${indent(workflowInputs(options), 6)}
      # Source upload is off by default. Enable only after repository and
      # Greenroom workspace policy have both been reviewed.
      source-upload-allowed: "false"${secrets}`;
}

// The simulator build for the prepare block: Expo (prebuild when ios/ is not
// tracked), bare React Native, or a plain Xcode project. CocoaPods is pinned
// to the lockfile's version because the hosted image refuses a lockfile from
// another version (setup preflight names this cocoapods-lockfile-drift). No
// CODE_SIGNING_ALLOWED=NO: an unsigned simulator build cannot use the
// Keychain, which a session import needs.
// The lockfile recipe the draft writes as comments when no Podfile.lock is
// tracked, and `pin-cocoapods` removes once the lockfile exists. LANG: pod
// install parses podspecs as UTF-8 only under a UTF-8 locale, and agent
// shells often have none (the Suelto run aborted on a podspec's non-ASCII
// byte). The generated ios/ tree (hundreds of MB of Pods) is deleted after
// the lockfile is copied out; it is gitignored and rebuilt in CI.
const LOCKFILE_RECIPE_COMMENT = [
  "# No Podfile.lock is tracked (ios/ is generated), so pods and the CocoaPods version must be pinned or CI resolves them differently every run. Produce the lockfile once, locally, then run `greenroom-onboard.mjs pin-cocoapods .` to pin its version below and drop this note:",
  "#   export LANG=en_US.UTF-8 && npx expo prebuild --platform ios --no-install && pod install --project-directory=ios",
  "#   mkdir -p .greenroom && cp ios/Podfile.lock .greenroom/Podfile.lock && rm -rf ios   # commit the lockfile; ios/ is regenerated in CI",
];
const LOCKFILE_RECIPE_LINE = /No Podfile\.lock is tracked|expo prebuild --platform ios --no-install && pod install|cp ios\/Podfile\.lock \.greenroom\/Podfile\.lock/;
export const COCOAPODS_PLACEHOLDER = "REPLACE_WITH_COCOAPODS_VERSION";

// The repository variable a public SDK key is read from: the key's family
// (REVENUECAT for EXPO_PUBLIC_REVENUECAT_API_KEY_IOS) plus _TEST_PUBLIC_KEY;
// the full name when two keys share a family.
export function sdkFamily(key) { return key.replace(/^EXPO_PUBLIC_/, "").match(/^([A-Z0-9]+)/)?.[1] ?? "SDK"; }
export function sdkVariableName(key, all = [key]) {
  const family = sdkFamily(key);
  const shared = all.filter((other) => sdkFamily(other) === family).length > 1;
  return shared ? `${key.replace(/^EXPO_PUBLIC_/, "")}_TEST_PUBLIC` : `${family}_TEST_PUBLIC_KEY`;
}

function iosPrepare(report, { appName, scheme, projectRoot, sdkKeys = [] }) {
  const lines = ["  set -euo pipefail"];
  const { build, framework, hosts } = report;
  const prefix = projectRoot === "." ? "" : `${projectRoot}/`;
  const urlKeys = hosts.envKeys.map((entry) => entry.key).filter((key) => !/SCHEME|DSN|STORE|DATABASE|^DB_/.test(key));
  const backendKeys = urlKeys.filter((key) => /(API|BACKEND|SERVER)_?(URL|HOST|ENDPOINT|BASE)/.test(key)).slice(0, 4);
  const otherKeys = urlKeys.filter((key) => !backendKeys.includes(key)).slice(0, 6);
  if (backendKeys.length) lines.push("  # Point the build at the isolated backend named in allowedHosts.", ...backendKeys.map((key) => `  export ${key}=REPLACE_WITH_ISOLATED_BACKEND_URL`));
  if (otherKeys.length) lines.push(`  # Other build-time hosts this app reads (${otherKeys.join(", ")}): every host they name must be in allowedHosts, or leave them unset so the feature is off in the test build.`);
  // Public SDK keys the app needs to start (an SDK that throws without one
  // takes the whole startup chain down). A TEST project's PUBLIC key only;
  // prepare runs with no credentials and this file is readable by anyone
  // with the repository, so a private key never goes here. The value comes
  // in through a GitHub Actions repository VARIABLE (vars.NAME), which keeps
  // it out of Git and leaves no placeholder in the file; the guard makes a
  // forgotten variable fail the build early with the variable named.
  if (sdkKeys.length) {
    lines.push("  # Public SDK keys the app needs to start: a TEST project's public key, never a private one (prepare has no credentials and cannot read repository secrets). Each is read from a repository variable (Settings > Secrets and variables > Actions > Variables) so the value is not in Git.");
    for (const key of sdkKeys) {
      const variable = sdkVariableName(key, sdkKeys);
      lines.push(`  export ${key}="\${{ vars.${variable} }}"`, `  test -n "$${key}" || { echo "Set the repository variable ${variable} to a ${sdkFamily(key)} TEST project's public key"; exit 1; }`);
    }
  } else {
    const candidates = candidateSdkKeys(hosts.sdkKeys ?? [], "ios");
    if (candidates.length) lines.push(`  # This app reads public SDK keys (${candidates.join(", ")}). If an SDK refuses to start without one (an init that throws), re-run the draft with --sdk-keys NAME to export a TEST project's public key here; otherwise leave them unset so the SDK stays off in the test build.`);
  }
  if (build.sentry) lines.push("  export SENTRY_DISABLE_AUTO_UPLOAD=true SENTRY_ALLOW_FAILURE=true  # no source-map upload from this secretless job");
  if (framework === "expo" || framework === "react-native") {
    lines.push("  npm ci --no-audit --no-fund");
    if (framework === "expo" && (build.iosIgnored || !build.xcworkspace)) lines.push("  npx --no-install expo prebuild --platform ios --no-install");
    if (build.lockfile && build.lockfile !== `${prefix}ios/Podfile.lock`) lines.push(`  cp ${build.lockfile.slice(prefix.length)} ios/Podfile.lock`);
    if (build.cocoapodsVersion) lines.push(`  sudo gem install cocoapods -v ${build.cocoapodsVersion} --no-document`, `  pod _${build.cocoapodsVersion}_ install --project-directory=ios --deployment`);
    else {
      // No lockfile in the tree: never an unpinned `pod install` (the hosted
      // image would resolve pods with whatever CocoaPods it ships, differently
      // from the owner's machine and from run to run). The owner produces
      // .greenroom/Podfile.lock once, locally, and the version it names is pinned here.
      lines.push(...LOCKFILE_RECIPE_COMMENT.map((line) => `  ${line}`),
        "  cp .greenroom/Podfile.lock ios/Podfile.lock",
        `  sudo gem install cocoapods -v ${COCOAPODS_PLACEHOLDER} --no-document`,
        `  pod _${COCOAPODS_PLACEHOLDER}_ install --project-directory=ios --deployment`,
      );
    }
  }
  const workspace = build.xcworkspace ? `-workspace ${build.xcworkspace.slice(prefix.length)}` : framework === "expo" ? `-workspace ios/${appName}.xcworkspace` : build.xcodeproj ? `-project ${build.xcodeproj.slice(prefix.length)}` : `-workspace ios/${appName}.xcworkspace`;
  lines.push(`  xcodebuild ${workspace} -scheme ${scheme} -configuration Release -sdk iphonesimulator -destination "generic/platform=iOS Simulator" -derivedDataPath "$RUNNER_TEMP/DerivedData" build`,
    `  mkdir -p build && rm -rf build/${appName}.app && cp -R "$RUNNER_TEMP/DerivedData/Build/Products/Release-iphonesimulator/${appName}.app" build/${appName}.app`);
  if (framework === "expo" || framework === "react-native") lines.push(`  test -f build/${appName}.app/main.jsbundle  # Metro-free: the JS bundle must be embedded`);
  return lines;
}

function manifestSkeleton(platform, repo) {
  if (repo?.environmentJsonSkeleton) return JSON.parse(repo.environmentJsonSkeleton(platform));
  const web = platform === "web";
  return { schemaVersion: "1.0", classification: "test", isolated: true, resetStrategy: web ? "ephemeral_deployment" : "fresh_install", networkControl: web ? "playwright" : "sandboxed_backend", allowedHosts: [web ? "127.0.0.1" : "api.example.test"], productionHosts: [] };
}

// A screen name from a route: groups dropped, a dynamic segment reads as
// "Detail", the root reads as "Home" (`/(tabs)/progress/competition/:id` is
// ProgressCompetitionDetailScreen). Unique per route, unlike the file name.
function screenNameFor(route, platform) {
  if (route.screen) return route.screen;
  const segments = route.id.split("/").filter((segment) => segment && !/^\(.*\)$/.test(segment)).map((segment) => (segment.startsWith(":") || segment.startsWith("*")) ? "detail" : segment);
  const words = segments.length ? segments : ["home"];
  const pascal = words.map((word) => word.replace(/[^A-Za-z0-9]+(.)?/g, (_, c) => (c ?? "").toUpperCase()).replace(/^./, (c) => c.toUpperCase())).join("");
  return platform === "ios" && !/(View|Screen|Page)$/.test(pascal) ? `${pascal}Screen` : pascal;
}
const LOW_VALUE_ROUTE = /(^|\/)(legal|modals?|diagnostics?|debug|dev|storybook|playground|licen[cs]es?|privacy|terms)(\/|$)/i;

// The contract allows 50 globs per state. A closure larger than that is
// collapsed directory by directory (the biggest first) until it fits; a
// directory glob still scopes correctly, just less finely.
export function capSources(entries, limit = 50) {
  let current = uniq(entries);
  while (current.length > limit) {
    const groups = new Map();
    for (const entry of current) { if (entry.includes("*")) continue; const dir = path.posix.dirname(entry); if (dir === "." ) continue; if (!groups.has(dir)) groups.set(dir, []); groups.get(dir).push(entry); }
    const biggest = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))[0];
    if (!biggest || biggest[1].length < 2) {
      // Only singletons left: collapse them to their parent directories.
      const parents = new Map();
      for (const entry of current) { const dir = entry.includes("*") ? path.posix.dirname(entry.replace(/\/\*\*$/, "")) : path.posix.dirname(entry); if (!parents.has(dir)) parents.set(dir, []); parents.get(dir).push(entry); }
      const [dir] = [...parents.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))[0];
      if (dir === "." || dir === "") return current.slice(0, limit);
      current = uniq(current.map((entry) => (entry === dir || entry.startsWith(`${dir}/`)) ? `${dir}/**` : entry));
      continue;
    }
    const [dir, members] = biggest;
    current = uniq(current.map((entry) => members.includes(entry) ? `${dir}/**` : entry));
  }
  return current;
}

function toStates(report, { auth, maxStates = 20, exclude = [], authenticated = [], entryOverride = null }) {
  const { router, platform } = report;
  const prefix = report.projectRoot === "." ? "" : `${report.projectRoot}/`;
  const listed = routeListed;
  const gated = (route) => auth.mechanism === "session_import" && (listed(route, authenticated) || route.authenticated === "inferred" || report.auth.gatedDirs.some((dir) => dir === "" ? !report.auth.signInRoutes.includes(route.id) : (route.dir === dir || route.dir?.startsWith(`${dir}/`))));
  const featureDirs = (name) => ["src/features", "src/screens", "src/modules", "features", "src/pages"].map((dir) => `${prefix}${dir}/${name}`).filter((dir) => exists(path.join(report.root, dir))).map((dir) => `${dir}/**`);
  // Redirect-only routes are not screens (their file is in sharedSources).
  let routes = router.routes.filter((route) => !listed(route, exclude) && !route.redirectOnly);
  // Tab screens first, then everything but legal/modal/diagnostic screens,
  // then routes no in-app navigation reaches (deep links, debug screens),
  // shallowest first; the cap keeps the head of that order and the report
  // lists the rest.
  routes.sort((a, b) => (a.id.includes("(tabs)") ? 0 : 1) - (b.id.includes("(tabs)") ? 0 : 1) || (LOW_VALUE_ROUTE.test(a.id) ? 1 : 0) - (LOW_VALUE_ROUTE.test(b.id) ? 1 : 0) || (a.inbound === "none" ? 1 : 0) - (b.inbound === "none" ? 1 : 0) || a.id.split("/").length - b.id.split("/").length || a.id.localeCompare(b.id));
  const candidates = routes;
  if (routes.length > maxStates) routes = routes.slice(0, maxStates);
  // Only routes the cap dropped are "omitted"; excluded and redirect-only routes were never candidates.
  const omitted = candidates.filter((route) => !routes.includes(route)).map((route) => route.id);
  const noInbound = routes.filter((route) => route.inbound === "none").map((route) => route.id);
  const states = routes.map((route) => {
    const screen = screenNameFor(route, platform);
    const feature = path.posix.basename(route.file).replace(/\.[^.]+$/, "").replace(/^index$/, path.posix.basename(path.posix.dirname(route.file))).toLowerCase();
    // sources = the route file plus every project file it reaches through
    // imports (minus sharedSources), plus a feature directory named after it.
    const state = { id: route.id, screen, route: route.id, sources: capSources(uniq([route.file, ...(route.sources ?? []).filter((file) => file !== route.file), ...featureDirs(feature)])), goal: `Reach ${screen} and confirm its primary content and primary action are visible. REPLACE with the observable outcome a user must achieve here.` };
    if (gated(route)) state.identity = { authenticated: true };
    return state;
  });
  if (!states.length) {
    const web = platform === "web";
    states.push({ id: "home", screen: "Home", route: web ? "/" : "HomeView", sources: [web ? `${prefix}src/**` : `${prefix}Sources/**`], goal: "Land on the home screen and confirm its primary action is visible. REPLACE with this app's real screens." });
  }
  // Where a fresh launch lands: the signed-in home for an imported session;
  // the onboarding or sign-in route when the app has a wall and starts
  // signed out; otherwise the index/home/today route.
  const home = states.find((state) => /^\/?(index|home|today|\(tabs\)\/(today|home|index))$/.test(state.id) || state.id === "/")?.id;
  const wallEntry = auth.mechanism !== "session_import" && report.auth.gatedDirs.length ? states.find((state) => report.auth.signInRoutes.includes(state.id))?.id : null;
  const entry = entryOverride ?? wallEntry ?? home ?? states.find((state) => !state.identity)?.id ?? states[0].id;
  const contract = { schemaVersion: "1.0", entryState: entry };
  if (router.routerKind && router.graphPaths) { contract.routerKind = router.routerKind; contract.graphPaths = router.graphPaths; }
  contract.sharedSources = uniq([...report.sharedSources, ".greenroom/**"]);
  contract.states = states;
  contract.transitions = [];
  return { contract, omitted, noInbound };
}

const list = (value) => String(value).split(",").map((entry) => entry.trim()).filter(Boolean);

function previewAddress(input) {
  let url;
  try { url = new URL(input); } catch { throw new Error("Expected an absolute preview URL."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.href.includes("${{")) {
    throw new Error("Use a literal HTTP(S) preview URL without credentials, query or fragment.");
  }
  return url;
}

export async function buildDraft(root, values) {
  const exclude = values.exclude ? list(values.exclude) : [];
  const report = detect(root, { projectRoot: values.root ?? null, exclude });
  const repo = await loadRepoModules();
  const platform = values.platform ?? report.platform;
  const framework = values.framework ?? report.framework;
  const projectRoot = values.root ?? report.projectRoot;
  const slug = values.app ?? report.suggestedSlug;
  if (!SLUG.test(slug)) throw new Error("--app must be a lowercase slug (a-z, 0-9, . _ -)");
  if (!["web", "ios"].includes(platform)) throw new Error("--platform must be web or ios");
  const pin = await resolvePin(values, platform);
  if (!pin) throw new Error("No workflow pin: pass --pin <sha> (from the quickstart's uses: line) or drop --offline so the docs can be read");
  const mechanism = values.auth ?? (report.auth.wall && platform === "ios" ? "session_import" : "signed_out");
  if (!["signed_out", "session_import"].includes(mechanism)) throw new Error("--auth must be signed_out or session_import");
  const source = values["auth-source"] ?? "secret";
  if (!["prepare", "secret"].includes(source)) throw new Error("--auth-source must be secret or prepare");
  if (values["auth-source"] && mechanism !== "session_import") throw new Error("--auth-source requires --auth session_import");
  if (values["preview-url"] && platform !== "web") throw new Error("--preview-url requires web");
  const preview = previewAddress(values["preview-url"] ?? WEB_PREVIEW_URL);
  const auth = { mechanism };
  if (mechanism === "session_import") {
    if (values["auth-source"]) auth.source = source;
    if (source === "secret") {
      auth.secret = values.secret ?? "GREENROOM_SESSION";
      if (!SECRET_NAME.test(auth.secret)) throw new Error("--secret is the NAME of the repository secret (A-Z, 0-9, _), never its value");
    } else if (values.secret !== undefined) throw new Error("Omit --secret for prepare issuance");
    if (platform === "web") {
      auth.target = { kind: "playwright-storage-state", origins: [preview.origin] };
      auth.reset = "fresh_context";
    } else {
      const accounts = values.accounts ? list(values.accounts) : report.auth.accounts;
      auth.target = { kind: values["target-kind"] ?? report.auth.kind ?? "expo-secure-store",
        service: values.service ?? report.auth.service ?? "app:no-auth",
        accounts: accounts.length ? accounts.slice(0, 8) : ["REPLACE_WITH_SESSION_KEY"] };
      if (values["access-group"]) auth.target.accessGroup = values["access-group"];
      auth.reset = "fresh_install";
    }
  }

  const allowedHosts = values["allowed-hosts"] ? list(values["allowed-hosts"]) : null;
  if (allowedHosts?.some(host => /[\s/@:*?#$]/.test(host) && !/^\[[a-f0-9:]+\]$/i.test(host))) throw new Error("Use exact hostnames in --allowed-hosts");
  const productionHosts = values["production-hosts"] !== undefined ? list(values["production-hosts"]) : uniq([...report.hosts.literal.filter((entry) => entry.kind === "api-or-service" || entry.kind === "asset-cdn").map((entry) => entry.host), ...report.hosts.sdk.flatMap((entry) => entry.hosts).filter((host) => !host.startsWith("<") && host !== "ingest.sentry.io")]);
  const manifest = manifestSkeleton(platform, repo);
  if (values["preview-url"]) manifest.classification = "preview";
  if (platform === "web") manifest.allowedHosts = uniq([preview.hostname, ...(allowedHosts ?? report.hosts.literal.filter((entry) => entry.kind === "font-cdn").map((entry) => entry.host))]);
  else manifest.allowedHosts = allowedHosts ?? ["REPLACE_WITH_TEST_BACKEND_HOST"];
  if (values["production-hosts"] && productionHosts.some(host => manifest.allowedHosts.some(h => h.toLowerCase() === host.toLowerCase()))) throw new Error("A production host cannot be in allowedHosts");
  manifest.productionHosts = productionHosts.filter((host) => !manifest.allowedHosts.map((value) => value.toLowerCase()).includes(host.toLowerCase()));
  manifest.sandboxPurchases = values["sandbox-purchases"] === "true" || values["sandbox-purchases"] === true;
  if (platform === "ios") manifest.notes = values.notes ?? `${framework === "expo" ? "Release simulator build" : "Simulator build"} compiled against the isolated test backend in allowedHosts (sandboxed_backend); production hosts are listed so a walk can prove it never reached one.`;
  manifest.auth = auth;

  const { contract, omitted, noInbound } = toStates(report, { auth, exclude, authenticated: values.authenticated ? list(values.authenticated) : [], entryOverride: values.entry ?? null });
  if (platform === "web" && mechanism === "session_import" && !values.authenticated) {
    const entry = contract.states.find(state => state.id === contract.entryState);
    if (entry && !report.auth.signInRoutes.includes(entry.id)) entry.identity = { authenticated: true };
  }
  if (values.entry && !contract.states.some((state) => state.id === values.entry)) throw new Error(`--entry ${values.entry} is not a drafted state`);
  // The account precondition: what server-side state the disposable account
  // must have for a fresh launch to land on the entry state (completed
  // onboarding, a built plan, a role). A bare account that lands on an
  // onboarding screen reads as a broken import on the first pass, so the
  // manifest records the answer and the checklist repeats it; until the
  // agent answers it (--account-state) the notes carry a named placeholder.
  const accountState = values["account-state"] ? String(values["account-state"]).trim() : null;
  if (accountState && !/^[^\n]{1,400}$/.test(accountState)) throw new Error("--account-state is one line of at most 400 characters describing the account's server-side state (never a credential)");
  if (auth.mechanism === "session_import" && !values.notes) manifest.notes = `${manifest.notes ? manifest.notes + " " : ""}Account precondition for entryState ${contract.entryState}: ${accountState ?? `${ACCOUNT_STATE_PLACEHOLDER} (what server-side state the disposable account must have so a fresh launch with the imported session lands on ${contract.entryState} instead of onboarding or sign-in; pass --account-state or edit this note)`}.`;
  const appName = values["app-name"] ?? report.build.appName ?? "REPLACE_WITH_APP_NAME";
  const scheme = values.scheme ?? report.build.scheme ?? appName;
  const bundleId = values["bundle-id"] ?? report.build.bundleId ?? null;
  const device = values.device ?? `Greenroom QA ${appName === "REPLACE_WITH_APP_NAME" ? "" : appName}`.trim();
  // Public SDK keys exported in prepare: --sdk-keys NAME,NAME, or the
  // public-looking keys the build reads (never a private-looking one).
  const sdkKeys = values["sdk-keys"] ? list(values["sdk-keys"]) : [];
  for (const key of sdkKeys) if (!/^[A-Z][A-Z0-9_]*$/.test(key) || (PRIVATE_KEY_NAME.test(key) && !PUBLIC_SDK_KEY_NAME.test(key))) throw new Error(`--sdk-keys ${key} is not the NAME of a public SDK key variable (a private credential never goes in prepare)`);
  const backendHost = values["backend-host"] ?? backendHostOf(manifest.allowedHosts, report);
  let prepare = null; let artifactPath = null;
  if (platform === "ios") {
    prepare = report.build.hasBuildSimulatorScript ? null : iosPrepare({ ...report, framework }, { appName, scheme, projectRoot, sdkKeys });
    artifactPath = `build/${appName}.app`;
  } else artifactPath = framework === "next" ? ".next" : report.build.outputDir ?? "dist";
  const workflow = workflowYaml({ uses: pin.uses, platform, framework: platform === "web" ? (framework === "next" ? "next" : "vite") : "custom", projectRoot, slug, bundleId, appName, device, allowedHosts: platform === "ios" ? manifest.allowedHosts : null, prepare, artifactPath, auth, previewUrl: values["preview-url"] ? preview.href : null });

  return { workflow, pin, platform, framework, slug, auth, manifest, contract, omitted, noInbound, backendHost, sdkKeys, accountState, report };
}

export async function draft(root, values) {
  const { workflow, ...result } = await buildDraft(root, values);
  const { manifest, contract } = result;
  const out = path.resolve(values.out);
  fs.mkdirSync(out, { recursive: true });
  const written = [];
  for (const [key, file] of Object.entries(FILES)) {
    const target = path.join(out, file);
    if (exists(target) && !values.overwrite) throw new Error(`${target} exists; drafts never overwrite an existing setup (pass --overwrite to replace a draft you made)`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const text = key === "workflow" ? workflow : JSON.stringify(key === "environment" ? manifest : contract, null, 2);
    fs.writeFileSync(target, `${text}\n`);
    written.push(posix(path.relative(out, target)));
  }
  return { ...result, out, written, inPlace: out === path.resolve(root) };
}
const ACCOUNT_STATE_PLACEHOLDER = "REPLACE_WITH_ACCOUNT_STATE";

// `pin-cocoapods DIR`: once .greenroom/Podfile.lock (or ios/Podfile.lock)
// exists, pin its COCOAPODS version in the workflow's two version lines and
// drop the drafted lockfile recipe, editing only those lines so hand-written
// goals, notes and hosts survive (re-drafting would need --overwrite).
export function pinCocoapods(directory, { lockfile: forced = null } = {}) {
  directory = path.resolve(directory);
  const workflowFile = path.join(directory, FILES.workflow);
  const workflow = readText(workflowFile);
  if (workflow === null) throw new Error(`${FILES.workflow} is missing; draft first`);
  const candidates = forced ? [forced] : [".greenroom/Podfile.lock", "ios/Podfile.lock"];
  const lockfile = candidates.find((file) => exists(path.join(directory, file)));
  if (!lockfile) throw new Error(`no Podfile.lock at ${candidates.join(" or ")}; produce it once locally (export LANG=en_US.UTF-8 && npx expo prebuild --platform ios --no-install && pod install --project-directory=ios), copy it to .greenroom/Podfile.lock, delete the generated ios/, then rerun`);
  const version = readText(path.join(directory, lockfile))?.match(/^COCOAPODS:\s*(\d+\.\d+\.\d+)\s*$/m)?.[1] ?? null;
  if (!version) throw new Error(`${lockfile} has no "COCOAPODS: X.Y.Z" line; it is not a CocoaPods lockfile`);
  const before = workflow.split("\n");
  const kept = before.filter((line) => !(/^\s*#/.test(line) && LOCKFILE_RECIPE_LINE.test(line)));
  const changed = [];
  const after = kept.map((line) => {
    let next = line.replaceAll(COCOAPODS_PLACEHOLDER, version);
    next = next.replace(/(gem install cocoapods\b[^\n]*?(?:-v|--version)[ =]+)\d+\.\d+\.\d+/, `$1${version}`).replace(/\bpod _\d+\.\d+\.\d+_/, `pod _${version}_`);
    if (next !== line) changed.push(next.trim());
    return next;
  });
  if (!after.some((line) => /\bpod _\d+\.\d+\.\d+_ install\b/.test(line))) throw new Error(`${FILES.workflow} has no CocoaPods install line to pin (expected \`pod _X.Y.Z_ install\` or the drafted placeholder)`);
  if (lockfile !== "ios/Podfile.lock" && !after.some((line) => new RegExp(`\\bcp\\s+${escapeRegExp(lockfile)}\\s+ios/Podfile\\.lock`).test(line))) {
    const index = after.findIndex((line) => /gem install cocoapods\b/.test(line));
    const indentation = after[index]?.match(/^\s*/)?.[0] ?? "        ";
    after.splice(index < 0 ? after.length : index, 0, `${indentation}cp ${lockfile} ios/Podfile.lock`);
    changed.push(`cp ${lockfile} ios/Podfile.lock`);
  }
  const text = after.join("\n");
  const removed = before.length - kept.length;
  if (text !== workflow) fs.writeFileSync(workflowFile, text);
  return { lockfile, version, changed, removedRecipeLines: removed, unchanged: text === workflow };
}

// The backend the session refreshes against: --backend-host, else the first
// allowed host that is neither an SDK host nor a CDN. Never simply the first
// allowed host (the Suelto cold run named its media CDN as the backend).
export function backendHostOf(allowedHosts, report) {
  const sdkHosts = new Set((report?.hosts?.sdk ?? []).flatMap((entry) => entry.hosts).map((host) => host.toLowerCase()));
  const backendKeyHosts = new Set((report?.hosts?.configHosts ?? []).filter((entry) => /(API|BACKEND|SERVER)_?(URL|HOST|ENDPOINT|BASE)/.test(entry.from)).map((entry) => entry.host.toLowerCase()));
  const hosts = allowedHosts ?? [];
  return hosts.find((host) => backendKeyHosts.has(host.toLowerCase()))
    ?? hosts.find((host) => !sdkHosts.has(host.toLowerCase()) && !/^(cdn|media|static|assets|img|images|files|fonts)\./i.test(host) && !/^(127\.0\.0\.1|localhost)$/.test(host) && !LINK_ONLY_HOSTS.test(host))
    ?? hosts[0] ?? null;
}

// ------------------------------------------------------------------- check
// Standalone equivalents of EnvironmentAttestationSchema and
// RouteStateContractSchema (packages/production/src/contracts.js), plus the
// workflow and cross-file checks setup preflight makes. Inside the Greenroom
// repository the real preflight runs and these add only the skill's own rules.
function validateManifest(value, issues) {
  const issue = (message) => issues.push({ file: FILES.environment, message });
  if (!isObject(value)) return issue("must be a JSON object");
  const allowed = ["schemaVersion", "classification", "isolated", "resetStrategy", "networkControl", "allowedHosts", "productionHosts", "sandboxPurchases", "notes", "auth"];
  for (const key of Object.keys(value)) if (!allowed.includes(key)) issue(`unknown field ${key} (the manifest is strict)`);
  if (value.schemaVersion !== "1.0") issue("schemaVersion must be \"1.0\"");
  if (!["preview", "staging", "test"].includes(value.classification)) issue("classification must be preview, staging or test");
  if (value.isolated !== true) issue("isolated must be the literal true");
  if (!["fresh_install", "test_hook", "ephemeral_deployment"].includes(value.resetStrategy)) issue("resetStrategy must be fresh_install, test_hook or ephemeral_deployment");
  if (!["playwright", "external_proxy", "sandboxed_backend"].includes(value.networkControl)) issue("networkControl must be playwright, external_proxy or sandboxed_backend");
  const hosts = Array.isArray(value.allowedHosts) ? value.allowedHosts : [];
  if (!Array.isArray(value.allowedHosts) || hosts.length < 1 || hosts.length > 50 || hosts.some((host) => typeof host !== "string" || !host || host.length > 253)) issue("allowedHosts must list 1 to 50 host names");
  const production = Array.isArray(value.productionHosts) ? value.productionHosts : value.productionHosts === undefined ? [] : null;
  if (production === null || production.length > 50 || production.some((host) => typeof host !== "string" || !host)) issue("productionHosts must be an array of up to 50 host names");
  const productionSet = new Set((production ?? []).map((host) => String(host).toLowerCase()));
  for (const host of hosts) if (productionSet.has(String(host).toLowerCase())) issue(`allowedHosts: production host ${host} cannot be allowlisted`);
  if (value.sandboxPurchases !== undefined && typeof value.sandboxPurchases !== "boolean") issue("sandboxPurchases must be a boolean");
  if (value.notes !== undefined && (typeof value.notes !== "string" || value.notes.length > 1000)) issue("notes must be a string of at most 1000 characters");
  const auth = value.auth ?? { mechanism: "signed_out" };
  if (!isObject(auth)) issue("auth must be an object");
  else if (auth.mechanism === "signed_out") { if (Object.keys(auth).length !== 1) issue("auth: signed_out takes no other field"); }
  else if (auth.mechanism === "session_import") {
    for (const key of Object.keys(auth)) if (!["mechanism", "source", "secret", "target", "reset"].includes(key)) issue(`auth: unknown field ${key}`);
    const source = auth.source === undefined ? "secret" : auth.source;
    if (!["secret", "prepare"].includes(source)) issue("auth.source must be secret or prepare");
    if (source === "secret" && (typeof auth.secret !== "string" || !SECRET_NAME.test(auth.secret))) issue("auth.secret must be an environment-variable style secret NAME (A-Z, 0-9, _), never a value");
    if (source === "prepare" && auth.secret !== undefined) issue("Omit auth.secret for prepare");
    if (auth.target?.kind === "playwright-storage-state") {
      if (auth.reset !== "fresh_context") issue("Web sessions require auth.reset fresh_context");
      const { origins, headers } = auth.target;
      for (const key of Object.keys(auth.target)) if (!["kind", "origins", "headers"].includes(key)) issue(`auth.target: unknown field ${key}`);
      if (!Array.isArray(origins) || !origins.length || origins.length > 10 || new Set(origins).size !== origins.length) issue("List 1 to 10 unique auth.target.origins");
      else for (const origin of origins) {
        try {
          const url = previewAddress(origin);
          if (url.origin !== origin || !hosts.includes(url.hostname)) throw new Error();
        } catch { issue("Every auth.target origin must be an exact HTTP(S) origin in allowedHosts"); }
      }
      if (headers !== undefined && (!Array.isArray(headers) || headers.length > 8 || headers.some(name => typeof name !== "string" || !/^[a-zA-Z0-9-]{1,80}$/.test(name)) || new Set(headers.map(name => name.toLowerCase())).size !== headers.length)) issue("List at most eight unique header names");
      return value;
    }
    if (auth.reset !== "fresh_install") issue("auth.reset must be fresh_install");
    if (value.resetStrategy !== "fresh_install") issue("auth.reset: session import requires resetStrategy fresh_install");
    const target = auth.target;
    if (!isObject(target)) issue("auth.target must declare kind, service and accounts");
    else {
      for (const key of Object.keys(target)) if (!["kind", "service", "accounts", "accessGroup"].includes(key)) issue(`auth.target: unknown field ${key}`);
      if (!["expo-secure-store", "keychain"].includes(target.kind)) issue("auth.target.kind must be expo-secure-store or keychain");
      if (typeof target.service !== "string" || !target.service || target.service.length > 200) issue("auth.target.service must be the Keychain service name");
      if (!Array.isArray(target.accounts) || !target.accounts.length || target.accounts.length > 8 || target.accounts.some((account) => typeof account !== "string" || !account || account.length > 200)) issue("auth.target.accounts must list 1 to 8 account keys");
      else if (new Set(target.accounts).size !== target.accounts.length) issue("auth.target.accounts must be unique");
      if (target.accessGroup !== undefined && (typeof target.accessGroup !== "string" || !target.accessGroup)) issue("auth.target.accessGroup must be a Keychain access group name");
    }
  } else issue("auth.mechanism must be signed_out or session_import");
  return value;
}

function validateContract(value, issues) {
  const issue = (message) => issues.push({ file: FILES.contract, message });
  if (!isObject(value)) return issue("must be a JSON object");
  const allowed = ["schemaVersion", "fixture", "entryState", "routerKind", "graphPaths", "sharedSources", "states", "transitions"];
  for (const key of Object.keys(value)) if (!allowed.includes(key)) issue(`unknown field ${key} (the contract is strict)`);
  if (typeof value.schemaVersion !== "string" || !value.schemaVersion) issue("schemaVersion must be a string");
  if ((value.routerKind == null) !== (value.graphPaths == null)) issue("routerKind and graphPaths must be declared together");
  if (value.routerKind != null && !["hash-spa", "expo-router", "react-navigation", "swiftui"].includes(value.routerKind)) issue("routerKind must be hash-spa, expo-router, react-navigation or swiftui");
  if (value.graphPaths != null && (!Array.isArray(value.graphPaths) || !value.graphPaths.length || value.graphPaths.length > 20)) issue("graphPaths must list 1 to 20 paths");
  if (["hash-spa", "react-navigation"].includes(value.routerKind) && value.graphPaths?.length !== 1) issue(`graphPaths: routerKind ${value.routerKind} takes exactly one graph path (a single source file)`);
  if (value.sharedSources !== undefined && (!Array.isArray(value.sharedSources) || value.sharedSources.length > 100 || value.sharedSources.some((glob) => typeof glob !== "string" || !glob))) issue("sharedSources must be an array of up to 100 globs");
  if (!Array.isArray(value.states) || !value.states.length || value.states.length > 20) issue("states must list 1 to 20 states");
  for (const state of Array.isArray(value.states) ? value.states : []) {
    if (!isObject(state)) { issue("states: every entry must be an object"); continue; }
    for (const key of Object.keys(state)) if (!["id", "route", "screen", "variant", "goal", "identity", "oracle", "setupTransitions", "sources"].includes(key)) issue(`state ${state.id ?? "?"}: unknown field ${key}`);
    if (typeof state.id !== "string" || !state.id || state.id.length > 240) issue("states: id is required");
    if (state.identity !== undefined && !isObject(state.identity)) issue(`state ${state.id}: identity must be an object`);
    if (state.sources !== undefined && (!Array.isArray(state.sources) || state.sources.length > 50 || state.sources.some((glob) => typeof glob !== "string" || !glob))) issue(`state ${state.id}: sources must be an array of up to 50 globs`);
    if (state.goal !== undefined && (typeof state.goal !== "string" || state.goal.length > 2000)) issue(`state ${state.id}: goal must be a string of at most 2000 characters`);
  }
  if (value.transitions !== undefined && !Array.isArray(value.transitions)) issue("transitions must be an array");
  for (const edge of Array.isArray(value.transitions) ? value.transitions : []) {
    if (!isObject(edge) || typeof edge.id !== "string" || typeof edge.from !== "string" || typeof edge.to !== "string") { issue("transitions: every entry needs id, from and to"); continue; }
    for (const key of Object.keys(edge)) if (!["id", "from", "to", "action", "actions", "preconditions"].includes(key)) issue(`transition ${edge.id}: unknown field ${key}`);
  }
  return value;
}

function authenticatedStartClaims(contract) {
  return (Array.isArray(contract?.states) ? contract.states : []).filter((state) => { const identity = isObject(state?.identity) ? state.identity : {}; return identity.authenticated === true || /^session[-_](injection|import)$/i.test(String(identity.rung ?? "")); }).map((state) => String(state.id));
}

// The workflow, read without a YAML parser: the drafted shape is one job
// with `uses:` and a `with:` block of `key: value` lines.
function readWorkflow(text) {
  const uses = text.match(/^\s*uses:\s*(\S+\/pass\.yml@([^\s]+))\s*$/m);
  const withValue = (key) => text.match(new RegExp(`^\\s+${escapeRegExp(key)}:\\s*(.+?)\\s*$`, "m"))?.[1]?.replace(/^["']|["']$/g, "") ?? null;
  const secretsBlock = text.match(/^\s*secrets:\s*\n((?:\s+\S.*\n?)+)/m)?.[1] ?? "";
  const session = secretsBlock.match(/^\s+session:\s*(.+?)\s*$/m)?.[1] ?? null;
  const prepare = text.match(/^\s+prepare:\s*\|\s*\n((?:[ \t]+.*\n?|\n)+?)(?=^\s{6}\S|\s*$)/m)?.[1] ?? text.match(/^\s+prepare:\s*(.+)$/m)?.[1] ?? "";
  return { uses: uses?.[1] ?? null, sha: uses?.[2] ?? null, platform: withValue("platform"), appId: withValue("app-id"), allowedHosts: withValue("allowed-hosts"), artifactPath: withValue("artifact-path"), targetUrl: withValue("target-url"), sessionSecret: session, prepare };
}

export async function check(directory, values) {
  directory = path.resolve(directory);
  const repo = await loadRepoModules();
  const issues = [];
  const files = walk(directory);
  const read = (file) => { const text = readText(path.join(directory, file)); if (text === null) issues.push({ file, message: "File is missing." }); return text; };
  const workflowText = read(FILES.workflow);
  const manifestText = read(FILES.environment);
  const contractText = read(FILES.contract);
  let manifest = null; let contract = null;
  const parse = (text, file) => { if (text === null) return null; try { return JSON.parse(text); } catch (error) { issues.push({ file, message: `Invalid JSON: ${error.message}` }); return null; } };
  const manifestRaw = parse(manifestText, FILES.environment);
  const contractRaw = parse(contractText, FILES.contract);
  let mode = "standalone";
  if (repo?.preflightSetup) {
    mode = "greenroom-repo-preflight";
    const result = repo.preflightSetup({ directory });
    // The preflight's one generic placeholder sentence is replaced by the
    // named placeholders and example values below.
    issues.push(...result.issues.filter((issue) => !/^Replace the example bundle, artifact, backend, and build settings/.test(issue.message)));
    manifest = manifestRaw; contract = contractRaw;
  } else {
    if (manifestRaw !== null) manifest = validateManifest(manifestRaw, issues);
    if (contractRaw !== null) contract = validateContract(contractRaw, issues);
    if (workflowText !== null) {
      const workflow = readWorkflow(workflowText);
      const issue = (message) => issues.push({ file: FILES.workflow, message });
      if (!workflow.uses) issue("A job must call Greenroom's reusable workflow: uses: justindc100/greenroom-action/.github/workflows/pass.yml@<40-char SHA>.");
      else if (!workflow.uses.startsWith(`${WORKFLOW_PATH}@`) || !/^[a-f0-9]{40}$/.test(workflow.sha)) issue(`uses: must be ${WORKFLOW_PATH}@<40-char commit SHA>.`);
      if (!workflow.appId) issue("required reusable workflow input app-id is missing.");
      if (!["web", "ios"].includes(workflow.platform)) issue("platform must be web or ios.");
      // Placeholders and example values are named individually below, in both modes.
      if (workflow.platform === "web" && !workflow.targetUrl) issue("web: target-url is required.");
      if (manifest) {
        if (workflow.platform === "web" && manifest.networkControl !== "playwright") issues.push({ file: FILES.environment, message: "Web previews require Playwright network containment." });
        if (workflow.platform === "ios" && !["sandboxed_backend", "external_proxy"].includes(manifest.networkControl)) issues.push({ file: FILES.environment, message: "iOS needs an attested sandboxed backend or external egress proxy." });
        if (workflow.platform === "ios" && manifest.resetStrategy !== "fresh_install") issues.push({ file: FILES.environment, message: "iOS requires resetStrategy fresh_install." });
      }
      // CocoaPods lockfile drift (the Suelto pilot's first hosted failure), as setup preflight names it.
      const lockfile = files.find((file) => file === "ios/Podfile.lock") ?? files.find((file) => /(^|\/)Podfile\.lock$/.test(file));
      const lockVersion = lockfile ? readText(path.join(directory, lockfile))?.match(/^COCOAPODS:\s*(\d+\.\d+\.\d+)\s*$/m)?.[1] ?? null : null;
      if (workflow.platform === "ios" && lockVersion) {
        const prepareCode = stripShellComments(workflow.prepare);
        const scripts = [...prepareCode.matchAll(/(?<![\w./-])((?:[\w.-]+\/)*[\w.-]+\.(?:sh|bash|py|rb|mjs|js))(?![\w./-])/g)].map((match) => readText(path.join(directory, match[1].replace(/^(?:\.\/)+/, ""))) ?? "");
        const corpus = [prepareCode, ...scripts].join("\n");
        const gemfileLock = files.find((file) => /(^|\/)Gemfile\.lock$/.test(file));
        const pinned = corpus.match(/gem install cocoapods\b[^\n]*?(?:-v|--version)[ =]+(\d+\.\d+\.\d+)/)?.[1] ?? corpus.match(/\bpod _(\d+\.\d+\.\d+)_/)?.[1] ?? (gemfileLock ? readText(path.join(directory, gemfileLock))?.match(/^\s+cocoapods \((\d+\.\d+\.\d+)\)/m)?.[1] : null) ?? null;
        if (pinned && pinned !== lockVersion) issues.push({ file: lockfile, code: "cocoapods-lockfile-drift", message: `cocoapods-lockfile-drift: ${lockfile} was written by CocoaPods ${lockVersion} but the build pins ${pinned}.` });
        else if (!pinned && lockVersion !== "1.17.0") issues.push({ file: lockfile, code: "cocoapods-lockfile-drift", message: `cocoapods-lockfile-drift: ${lockfile} was written by CocoaPods ${lockVersion}; the macos-26 image ships 1.17.0, which refuses a lockfile from another version, and nothing in prepare pins one. Add \`sudo gem install cocoapods -v ${lockVersion}\` and \`pod _${lockVersion}_ install\`.` });
      }
      for (const match of workflow.prepare.matchAll(/\bbrew\s+--prefix\s+([\w@.+-]+)/g)) if (!new RegExp(`brew\\s+(?:install|list)\\b[^\\n]*\\b${escapeRegExp(match[1].split("@")[0])}`).test(workflow.prepare)) issues.push({ file: FILES.workflow, code: "brew-formula-not-installed", message: `brew-formula-not-installed: prepare locates ${match[1]} with brew --prefix but never installs it.` });
    }
    if (manifest && /example\.(test|com)/.test(JSON.stringify(manifest))) issues.push({ file: FILES.environment, code: "example-value", message: `Example hosts remain (${uniq([...JSON.stringify(manifest).matchAll(/[a-z0-9.-]*example\.(?:test|com)/g)].map((match) => match[0])).join(", ")}); declare only the actual isolated preview and its dependencies.` });
    if (contract && Array.isArray(contract.states)) {
      const ids = new Set(contract.states.map((state) => state.id));
      if (contract.entryState && !ids.has(contract.entryState)) issues.push({ file: FILES.contract, message: "Entry state is not declared." });
      for (const state of contract.states) {
        if (!state.goal || !state.sources?.length) issues.push({ file: FILES.contract, message: `${state.id} needs an observable goal and source mappings for reliable scoping.` });
        else if (!state.sources.some((pattern) => files.some((file) => matchesGlob(file, pattern)))) issues.push({ file: FILES.contract, message: `${state.id}: none of the declared source patterns matches a file. Replace the example mappings.` });
      }
      for (const edge of contract.transitions ?? []) if (!ids.has(edge.from) || !ids.has(edge.to)) issues.push({ file: FILES.contract, message: `Transition ${edge.id} references an unknown state.` });
    }
  }
  // The skill's own rules, in both modes.
  if (workflowText !== null) {
    const workflow = readWorkflow(workflowText);
    // Shell comments are not build settings: a comment that says "never add
    // CODE_SIGNING_ALLOWED=NO" must not trip the unsigned-build rule.
    const prepareCode = stripShellComments(workflow.prepare);
    const expected = values.pin ? String(values.pin).replace(/^.*@/, "") : repo?.PASS_WORKFLOW_USES ? repo.PASS_WORKFLOW_USES.split("@")[1] : values.offline ? null : await fetchStablePin({ platform: workflow.platform ?? "web" }).then((pin) => pin.sha).catch(() => null);
    // Placeholders, each named with its count, so the message says exactly what is left.
    namePlaceholders(workflowText, FILES.workflow, issues);
    for (const example of ["api.example.test", "com.example.app", "REPLACE_WITH_APP_NAME"]) if (workflowText.includes(example) && !/^REPLACE_WITH/.test(example)) issues.push({ file: FILES.workflow, code: "example-value", message: `The example value ${example} is still in the workflow; replace it with this app's own.` });
    if (workflow.platform === "ios" && prepareCode) {
      // CocoaPods: never an unpinned `pod install` (the hosted image resolves
      // pods with its own CocoaPods, differently from the owner's machine and
      // from run to run); and a lockfile the prepare block copies must exist.
      if (/(^|[;&|]\s*|\n\s*)pod\s+install\b/.test(prepareCode) && !/\bpod\s+_\d+\.\d+\.\d+_\s+install\b/.test(prepareCode)) issues.push({ file: FILES.workflow, code: "cocoapods-unpinned", message: "prepare runs an unpinned `pod install`. Track a Podfile.lock (produce it once locally: `npx expo prebuild --platform ios --no-install && pod install --project-directory=ios`, then copy ios/Podfile.lock to .greenroom/Podfile.lock and commit it), copy it into ios/ in prepare, and pin CocoaPods to its COCOAPODS: version (`sudo gem install cocoapods -v X.Y.Z` and `pod _X.Y.Z_ install --project-directory=ios --deployment`)." });
      for (const match of prepareCode.matchAll(/\bcp\s+(\S*Podfile\.lock)\s+\S+/g)) if (!exists(path.join(directory, match[1].replace(/^(?:\.\/)+/, "")))) issues.push({ file: FILES.workflow, code: "podfile-lock-missing", message: `prepare copies ${match[1]} but that file does not exist in the tree. Produce it locally (prebuild, then pod install), copy it to that path and commit it.` });
    }
    if (prepareCode) {
      // prepare runs with no credentials: it cannot receive a repository
      // secret, and a private key pasted into it is exposed to anyone who
      // can read the repository.
      if (/\$\{\{\s*secrets\./.test(workflow.prepare)) issues.push({ file: FILES.workflow, code: "private-key-in-prepare", message: "prepare references the secrets context; a reusable workflow's inputs cannot carry repository secrets, and prepare must never handle a private key. Public SDK keys go through a GitHub Actions variable (vars.NAME); use secrets.session for static payloads or mint a disposable session in prepare." });
      for (const match of prepareCode.matchAll(/\bexport\s+([A-Z][A-Z0-9_]*)=("?)([^\s"]+)\2/g)) {
        const [, name, , value] = match;
        if (/REPLACE_WITH|\$\{\{\s*vars\.|^\$/.test(value)) continue;
        const privateValue = /^(sk_(live|test)_|rk_live_|AKIA[0-9A-Z]{16}|ghp_|github_pat_|xox[abp]-|-----BEGIN|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/.test(value);
        if (privateValue || (PRIVATE_KEY_NAME.test(name) && !PUBLIC_SDK_KEY_NAME.test(name) && !/^(true|false|\d+|[A-Za-z]+)$/.test(value))) issues.push({ file: FILES.workflow, code: "private-key-in-prepare", message: `prepare exports ${name} with a value that looks like a private credential. Only a TEST project's PUBLIC SDK key may be exported here (through vars.NAME); remove it and rotate it if it was real.` });
      }
    }
    if (expected && workflow.sha && workflow.sha !== expected) issues.push({ file: FILES.workflow, message: `uses: pins ${workflow.sha} but the current stable pin is ${expected}; update the pin.` });
    if (!expected && !values.offline) issues.push({ file: FILES.workflow, message: "The pin could not be verified against the public docs; confirm it equals the quickstart's uses: line." });
    if (manifest?.allowedHosts && workflow.platform === "ios") {
      const declared = list(workflow.allowedHosts ?? "").sort().join(",");
      if (declared && declared !== [...manifest.allowedHosts].sort().join(",")) issues.push({ file: FILES.workflow, message: `allowed-hosts (${declared}) must equal the manifest's allowedHosts (${manifest.allowedHosts.join(",")}).` });
    }
    const mechanism = manifest?.auth?.mechanism ?? "signed_out";
    const prepared = manifest?.auth?.source === "prepare";
    if (workflow.platform === "web" && workflow.targetUrl) {
      try {
        const target = previewAddress(workflow.targetUrl);
        if (!manifest?.allowedHosts?.includes(target.hostname)) throw new Error();
      } catch { issues.push({ file: FILES.workflow, message: "target-url needs an isolated preview host in allowedHosts." }); }
    }
    if (prepared && prepareCode.includes("node scripts/greenroom-session.mjs") && !files.some(file => /(^|\/)scripts\/greenroom-session\.mjs$/.test(file))) {
      issues.push({ file: FILES.workflow, message: "Supply scripts/greenroom-session.mjs or replace the example issuer command in prepare." });
    }
    if (prepared && (workflow.sessionSecret || !/\bGREENROOM_SESSION_FILE\b/.test(prepareCode))) issues.push({ file: FILES.workflow, message: "For prepare, omit secrets.session and write the payload to GREENROOM_SESSION_FILE." });
    if (mechanism === "session_import" && !prepared && !workflow.sessionSecret) issues.push({ file: FILES.workflow, message: `The manifest declares session_import but the job passes no session secret. Add:\n    secrets:\n      session: \${{ secrets.${manifest.auth.secret ?? "GREENROOM_SESSION"} }}` });
    if (mechanism === "session_import" && workflow.sessionSecret && manifest?.auth?.secret && workflow.sessionSecret.replace(/\s/g, "") !== "${{secrets." + manifest.auth.secret + "}}") issues.push({ file: FILES.workflow, message: "secrets.session must reference the exact secret named in the manifest." });
    if (mechanism === "signed_out" && workflow.sessionSecret) issues.push({ file: FILES.workflow, message: "The job passes a session secret but the manifest is signed_out; declare auth.mechanism session_import or drop secrets.session." });
    if (mechanism === "session_import" && (workflow.platform === "web") !== (manifest.auth.target?.kind === "playwright-storage-state")) issues.push({ file: FILES.environment, message: "Session target must match the platform. Use playwright-storage-state on web and Keychain on iOS." });
    if (mechanism === "session_import" && workflow.platform === "ios" && /CODE_SIGNING_ALLOWED\s*=\s*NO/.test(prepareCode)) issues.push({ file: FILES.workflow, message: "CODE_SIGNING_ALLOWED=NO produces an unsigned simulator build, which cannot use the Keychain; a session import needs an ad-hoc signed build." });
    const claims = authenticatedStartClaims(contract);
    if (claims.length && mechanism !== "session_import") issues.push({ file: FILES.environment, message: `state contract claims an authenticated start for ${claims.slice(0, 5).join(", ")} but the environment manifest declares no session import mechanism (auth.mechanism).` });
    if (mechanism === "session_import" && !claims.length) issues.push({ file: FILES.contract, message: "The manifest imports a session but no state declares identity.authenticated: true; mark the signed-in screens." });
  }
  if (manifestText !== null) namePlaceholders(manifestText, FILES.environment, issues);
  if (contractText !== null && /REPLACE with/.test(contractText)) {
    const states = (Array.isArray(contractRaw?.states) ? contractRaw.states : []).filter((state) => /REPLACE with/.test(String(state?.goal ?? ""))).map((state) => state.id);
    issues.push({ file: FILES.contract, code: "owner-placeholder", message: `Rewrite the drafted goals as observable outcomes; ${states.length} state(s) still carry the drafted "REPLACE with" goal: ${states.slice(0, 20).join(", ")}.` });
  }
  const importPaths = findImportPaths(directory, ".", files).filter((finding) => !finding.file.startsWith(".greenroom/"));
  if ((manifest?.auth?.mechanism ?? "signed_out") === "session_import") for (const finding of importPaths) issues.push({ file: finding.file, code: finding.code, message: `possible in-app session import path (${finding.code}, line ${finding.line}): ${finding.why}. Remove it; Greenroom imports sessions outside the app. ${finding.excerpt}` });
  // ready=false with only owner placeholders left is the expected end of a
  // non-interactive run: the values are the owner's decisions, not the agent's.
  const readyExceptPlaceholders = issues.length > 0 && issues.every((issue) => issue.code === "owner-placeholder");
  return { ready: issues.length === 0, readyExceptPlaceholders, mode, checkedRevision: "working-tree", issues, importPaths, remainingChecks: ["Build and launch the isolated preview in CI.", "Verify allowed hosts against actual network requests.", "Confirm the declared screens and goals match the app.", "Complete a real PR pass and inspect its evidence and GitHub Check."] };
}

// `# comment` lines and trailing ` # comments` removed; a `#` inside a
// word or a URL (`$RUNNER_TEMP`, `https://x/#y`) is not a comment.
export function stripShellComments(text) {
  return String(text ?? "").split("\n").map((line) => line.replace(/^\s*#.*$/, "").replace(/\s+#.*$/, "")).join("\n");
}

// Each REPLACE_WITH_* token by name and count, so the check says exactly
// which placeholder is left rather than "replace the example settings".
const PLACEHOLDER_CATEGORIES = [
  [/BACKEND/, "the isolated backend"],
  [/SDK_KEY|PUBLIC_KEY/, "a test-project public SDK key"],
  [/COCOAPODS/, "the lockfile's CocoaPods version"],
  [/ACCOUNT_STATE/, "the account's server-side state for the entry state"],
  [/SESSION_KEY/, "the Keychain key the app reads its session from"],
  [/BUNDLE_ID|APP_NAME/, "the app's bundle identifier or name"],
];
function namePlaceholders(text, file, issues) {
  const counts = new Map();
  for (const match of text.matchAll(/REPLACE_WITH(?:_[A-Z0-9]+)+(?![A-Z0-9])/g)) counts.set(match[0], (counts.get(match[0]) ?? 0) + 1);
  if (!counts.size) return;
  const listed = [...counts.entries()].map(([token, count]) => `${token}${count > 1 ? ` (${count} occurrences)` : ""}`).join(", ");
  // Only the categories still present are named, so the message says what
  // is actually left rather than repeating the whole list every time.
  const categories = uniq([...counts.keys()].map((token) => PLACEHOLDER_CATEGORIES.find(([pattern]) => pattern.test(token))?.[1] ?? "a value only the owner can decide"));
  issues.push({ file, code: "owner-placeholder", message: `Placeholder${counts.size > 1 ? "s" : ""} still to resolve in ${file}: ${listed}. ${counts.size > 1 ? "Each is" : "It is"} a value only the owner can decide (${categories.join("; ")}).` });
}

// ------------------------------------------------------------- checklist
export function ownerChecklist({ platform, auth, manifest, slug, contract = null, backendHost = null, sdkKeys = [], accountState = null }) {
  const items = [];
  const host = backendHost ?? backendHostOf(manifest.allowedHosts, null);
  const hostText = !host || /REPLACE_WITH/.test(host) ? "the isolated backend host (still to be decided; it replaces the REPLACE_WITH placeholder in allowedHosts and in prepare)" : `the isolated backend ${host} (the host the app's session refreshes against; it is in allowedHosts)`;
  if (auth?.mechanism === "session_import") {
    const entry = contract?.entryState ?? "the entry state";
    // Item 0: the state the account must be in. A bare account that lands on
    // onboarding reads as a broken import on the first pass.
    items.push(accountState
      ? `Put the disposable account in the state ${entry} needs before issuing its session: ${accountState}. (Recorded in the manifest notes.)`
      : `Decide what server-side state the disposable account must have for a fresh launch with the imported session to land on ${entry} rather than onboarding or sign-in (completed onboarding, a built plan, a role, an entitlement); write it into the manifest notes (the draft left ${ACCOUNT_STATE_PLACEHOLDER} there; \`--account-state\` fills it) and put the account in that state before issuing its session.`);
    items.push(`Create that account on ${hostText}; synthetic data only, minimal role, never a production or personal account.`);
    if (auth.source === "prepare") items.push("Provide scripts/greenroom-session.mjs to mint a fresh session against the isolated backend. Emit only JSON to stdout for GREENROOM_SESSION_FILE. Never provide a production credential or private key.");
    else if (platform === "web") items.push(`Run greenroom auth capture ${auth.target.origins[0]} --allowed-hosts ${manifest.allowedHosts.join(",")}${manifest.productionHosts?.length ? " --production-hosts " + manifest.productionHosts.join(",") : ""} and save the private file as repository secret ${auth.secret}. Never commit it. Run greenroom doctor --session-file .greenroom-session.json before deleting it.`);
    else items.push(`Issue a session for it with the backend's normal session issuer (the same function or endpoint sign-in calls) and store the JSON object {${auth.target.accounts.map((account) => `"${account}": "…"`).join(", ")}} as the repository secret ${auth.secret}. Never paste the value into a file, a PR, a chat or a workflow input.`);
    items.push("Keep the session long enough for a 45-minute job (a refresh token, not a short-lived access token); rotate on a schedule and immediately if it was ever printed.");
    if (auth.source !== "prepare") items.push("If the backend rotates refresh tokens, use --auth-source prepare to issue a disposable session for each pass.");
  }
  for (const key of sdkKeys) items.push(`Set the repository variable ${sdkVariableName(key, sdkKeys)} (Settings > Secrets and variables > Actions > Variables, not Secrets) to a ${sdkFamily(key)} TEST project's PUBLIC key; prepare exports it as ${key} and stops early if it is unset. A private key never goes in prepare; the alternative is guarding the SDK in a test build so the app starts without it.`);
  items.push("Install the Greenroom GitHub App on this repository (read-only): https://github.com/apps/greenroom-virtual-user/installations/new");
  items.push(`Connect the repository in Greenroom and name the app "${slug}" (the app-id in the workflow).`);
  items.push("Review the diff, then merge the three setup files into the base branch FIRST: policy is read from the base revision, so a pull request cannot start a pass until they are there.");
  items.push("Open a separate test pull request that changes a mapped screen; the Check on that PR links the report. The first pass finds the hosts you forgot: an off-allowlist request ends the walk with the host named, and the fix is completing allowedHosts, not widening policy.");
  items.push("Cost: every workspace gets 100 free screen checks; after that a plan is required (Starter $49/month with 100 included then $0.60 per check, Team $349/month with 1,000 included then $0.50, Scale $999/month with 3,500 included then $0.40; https://docs.getgreenroom.io/docs/pricing). Only judged screens are charged, and a pass is bounded at 20 screen checks and 10 minutes by default.");
  if (platform === "ios") items.push("Hosted macOS preparation (simulator boot, runner build) is measured at several minutes; keep the job's 45-minute limit and cache Pods/DerivedData in a separate build job if the build itself is slow.");
  return items;
}

// -------------------------------------------------------------------- main
function printReport(report) {
  const lines = [];
  lines.push(`Project: ${report.root}${report.projectRoot === "." ? "" : ` (project root ${report.projectRoot})`}`);
  lines.push(`Framework: ${report.framework} -> platform ${report.platform}; suggested app-id ${report.suggestedSlug}`);
  lines.push(`Router: ${report.router.routerKind ?? "none detected"}${report.router.graphPaths ? ` (graphPaths ${report.router.graphPaths.join(", ")})` : ""}; ${report.router.routes.length} route(s); each route's sources are the files it reaches through imports`);
  for (const route of report.router.routes.slice(0, 40)) lines.push(`  ${route.id}  <- ${route.file}${route.redirectOnly ? "  (redirect only: not a screen, listed in sharedSources)" : ""}${route.authenticated === "inferred" ? "  (reachable only from gated screens: authenticated start inferred; confirm)" : ""}${route.inbound === "none" ? "  (NO in-app navigation reaches it: a deep link, a debug screen, or a computed route; drop it with --exclude unless it is the entry)" : ""}; sources: ${route.sources.length} file(s)${route.sources.length > 1 ? ` (${route.sources.slice(1, 4).join(", ")}${route.sources.length > 4 ? ", …" : ""})` : ""}`);
  if (report.router.routes.length > 40) lines.push(`  … ${report.router.routes.length - 40} more`);
  const unreachable = report.router.routes.filter((route) => route.inbound === "none").map((route) => route.id);
  if (unreachable.length) lines.push(`Routes with no in-app navigation (deep link, debug, or computed): ${unreachable.join(", ")}`);
  lines.push(`Shared sources (layouts, redirect-only routes, theme files, and what EVERY kept screen imports${report.excluded?.length ? `, computed after --exclude ${report.excluded.join(",")}` : "; pass --exclude to compute this over the kept screens only"}): ${report.sharedSources.join(", ") || "none found; name the layouts and the files every screen imports"}`);
  lines.push(`Build: ${report.build.appName ?? "?"} bundle ${report.build.bundleId ?? "?"}; ${report.build.xcworkspace ?? report.build.xcodeproj ?? "no Xcode project in the tree"}${report.build.iosIgnored ? " (ios/ is gitignored: prebuild in CI)" : ""}; CocoaPods lockfile ${report.build.lockfile ?? "none"}${report.build.cocoapodsVersion ? ` (${report.build.cocoapodsVersion})` : ""}${report.build.sentry ? "; Sentry present (disable source-map upload)" : ""}`);
  lines.push("Hosts found in source (decide allowedHosts from what the TEST build contacts; the rest go to productionHosts):");
  for (const entry of report.hosts.literal) lines.push(`  ${entry.kind.padEnd(16)} ${entry.host}  (${entry.count} file(s): ${entry.files.slice(0, 2).join(", ")})`);
  for (const entry of report.hosts.sdk) lines.push(`  sdk              ${entry.hosts.join(", ")}  via ${entry.dependency}: ${entry.note}`);
  for (const entry of report.hosts.envKeys) lines.push(`  build-time       process.env.${entry.key}  (${entry.files[0]}): the host it names at build time must be listed`);
  for (const entry of report.hosts.configHosts) lines.push(`  config           ${entry.host}  from ${entry.from}`);
  const candidates = candidateSdkKeys(report.hosts.sdkKeys ?? [], report.platform);
  if (candidates.length) lines.push(`  sdk-keys         ${candidates.join(", ")}: public SDK keys the build reads (one per family; ${report.hosts.sdkKeys.length} variables in all). If an SDK refuses to start without its key, draft with --sdk-keys NAME so prepare exports a TEST project's public key; a private key never goes in prepare.`);
  for (const entry of (report.hosts.sdkKeys ?? []).filter((item) => item.kind !== "public-sdk-key").slice(0, 8)) lines.push(`  key-variable     process.env.${entry.key}  (${entry.files[0]}): ${entry.kind === "private-looking" ? "looks private: never in prepare; the test build must work without it" : "decide whether it is a public SDK key (allowed in prepare, test project only) or a credential (never)"}`);
  lines.push(`Auth: ${report.auth.wall ? "sign-in wall detected" : "no sign-in wall detected"}${report.auth.kind ? `; storage ${report.auth.kind} service ${report.auth.service}` : ""}${report.auth.accounts.length ? `; keys ${report.auth.accounts.join(", ")}` : ""}${report.auth.gatedDirs.length ? `; gated layouts ${report.auth.gatedDirs.map((dir) => dir || "(root)").join(", ")}` : ""}${report.auth.providers.length ? `; providers ${report.auth.providers.join(", ")}` : ""}${report.auth.requireAuthentication ? "; WARNING requireAuthentication items cannot be imported" : ""}`);
  for (const signal of report.auth.signals) lines.push(`  ${signal.file}: ${signal.signal}`);
  lines.push(`In-app session import paths to remove (${report.importPaths.length}):`);
  for (const finding of report.importPaths) lines.push(`  ${finding.file}:${finding.line} ${finding.code}: ${finding.excerpt}`);
  lines.push(`Existing setup: ${Object.entries(report.existing).filter(([, present]) => present).map(([key]) => FILES[key]).join(", ") || "none"}`);
  return lines.join("\n");
}

async function main() {
  const { values, positional } = parseArgs(process.argv.slice(2));
  const command = positional[0];
  if (!command || values.help) {
    console.log("Usage: greenroom-onboard.mjs detect [DIR] [--exclude route,route*] [--json] | pin [--platform web|ios] | draft [DIR] --out DIR --app SLUG [--pin SHA] [--preview-url URL] [--auth signed_out|session_import] [--auth-source secret|prepare] [--secret NAME] [--accounts a,b] [--service S] [--target-kind expo-secure-store|keychain] [--account-state \"...\"] [--allowed-hosts h1,h2] [--production-hosts h1,h2] [--backend-host HOST] [--sdk-keys ENV_NAME,ENV_NAME] [--bundle-id ID] [--app-name NAME] [--scheme S] [--device NAME] [--exclude route,route*] [--authenticated route,route*] [--entry route] [--platform web|ios] [--framework F] [--root DIR] [--sandbox-purchases true] [--offline] [--overwrite] | pin-cocoapods DIR [--lockfile PATH] | check DIR [--pin SHA] [--offline] [--json]");
    return;
  }
  if (command === "detect") {
    const report = detect(positional[1] ?? process.cwd(), { projectRoot: values.root ?? null, exclude: values.exclude ? list(values.exclude) : [] });
    console.log(values.json ? JSON.stringify(report, null, 2) : printReport(report));
    return;
  }
  if (command === "pin") {
    const pin = await fetchStablePin({ platform: values.platform ?? "web", docsUrl: values["docs-url"] ?? null });
    pin.release = await releaseNameOf(pin.sha, { docsUrl: values["release-docs-url"] ?? null });
    console.log(values.json ? JSON.stringify(pin) : `uses: ${pin.uses}\n(read from ${pin.source})\nrelease: ${pin.release}\nRecord the SHA in your setup; it is the identity Greenroom trusts. The release name is for matching issues and changelogs written in release numbers.`);
    return;
  }
  if (command === "pin-cocoapods") {
    if (!positional[1]) throw new Error("pin-cocoapods DIR: the directory that holds .github/workflows/greenroom.yml and the lockfile");
    const result = pinCocoapods(positional[1], { lockfile: values.lockfile ?? null });
    console.log(result.unchanged ? `${FILES.workflow} already pins CocoaPods ${result.version} from ${result.lockfile}; nothing changed.` : `Pinned CocoaPods ${result.version} (from ${result.lockfile}) in ${FILES.workflow}: ${result.changed.join("; ")}${result.removedRecipeLines ? `; removed ${result.removedRecipeLines} lockfile-recipe comment line(s)` : ""}. No other line changed; goals, notes and hosts are untouched. Commit ${result.lockfile} with the setup.`);
    return;
  }
  if (command === "draft") {
    if (!values.out) throw new Error("--out DIR is required (a new directory, or the repository root when it has no Greenroom setup yet)");
    const result = await draft(positional[1] ?? process.cwd(), values);
    if (values.json) { console.log(JSON.stringify({ ...result, report: undefined }, null, 2)); return; }
    console.log(`Drafted ${result.written.join(", ")} under ${result.out} for ${result.platform}/${result.framework} app "${result.slug}" (workflow pin ${result.pin.sha} from ${result.pin.source}; auth ${result.auth.mechanism}).`);
    if (result.omitted.length) console.log(`States omitted to stay under the 20-state cap (add the important ones by hand): ${result.omitted.join(", ")}`);
    if (result.noInbound.length) console.log(`Drafted states that no in-app navigation reaches (a deep link, a debug screen, or a route the scan cannot see): ${result.noInbound.join(", ")}. Keep only what a walk from ${result.contract.entryState} can reach; drop the rest with --exclude and re-draft, or delete them from the contract.`);
    if (result.auth.mechanism === "session_import" && !result.accountState) console.log(`Account precondition not given: answer "what server-side state must the account have for a fresh launch to land on ${result.contract.entryState}?" from the gated layout's conditions, then re-draft with --account-state "..." or replace ${ACCOUNT_STATE_PLACEHOLDER} in the manifest notes by hand.`);
    const placeholders = [];
    for (const file of result.written) { const text = readText(path.join(result.out, file)) ?? ""; for (const match of uniq([...text.matchAll(/REPLACE_WITH(?:_[A-Z0-9]+)+(?![A-Z0-9])|REPLACE with[^."\n]*/g)].map((m) => m[0]))) placeholders.push(`${file}: ${match}`); }
    if (placeholders.length) console.log(`Placeholders to resolve before the check passes:\n  ${placeholders.join("\n  ")}`);
    console.log("\nOwner checklist (only the repository owner can do these):");
    for (const [index, item] of ownerChecklist(result).entries()) console.log(`  ${index + 1}. ${item}`);
    if (!result.inPlace) console.log(`\nCopy the three files from ${result.out} into the repository root, then delete ${result.out}; it must not be left in the working tree. (Re-run with --out . to draft in place when the repository has no Greenroom setup yet.)`);
    console.log("\nNo repository file outside --out was changed; nothing was committed, pushed or uploaded; no secret value was read or written.");
    return;
  }
  if (command === "check") {
    if (!positional[1]) throw new Error("check DIR: the directory that holds .github/workflows/greenroom.yml and .greenroom/");
    const result = await check(positional[1], values);
    console.log(JSON.stringify(result, null, 2));
    if (!result.ready) process.exitCode = 1;
    return;
  }
  throw new Error(`unknown command ${command}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 2; });
}
