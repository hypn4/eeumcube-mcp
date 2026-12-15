export interface AuroraSource {
  id?: string;
  title?: string;
  url?: string;
  publisher?: string;
  publisherIconUrl?: string;
  publishedAt?: string;
  summary?: string;
  documentIdentity?: {
    originalId?: string;
    gsid?: string;
  };
}

export interface AuroraComponent {
  id: string;
  component: string;
  pending?: boolean;
  title?: string;
  children?: string[];
  blocks?: AuroraComponent[];
  text?: string;
  variant?: string;
  ordered?: boolean;
  items?: Array<string | { text?: string; sources?: AuroraSource[] }>;
  columns?: Array<{ key: string; label: string }>;
  rows?: Array<Record<string, unknown>>;
  code?: string;
  language?: string;
  latex?: string;
  images?: Array<{ alt?: string; url?: string; caption?: string; link?: string }>;
  description?: string;
  fields?: Array<{ label?: string; value?: string }>;
  query?: string;
  sources?: AuroraSource[];
  file_id?: string;
  name?: string;
  mime_type?: string;
  size?: number;
  version?: number;
  [key: string]: unknown;
}

export type AuroraPatch =
  | { op: "append_text"; id: string; text: string }
  | { op: "upsert_component"; component: AuroraComponent }
  | { op: "remove_component"; id: string }
  | { op: "upsert_source"; id: string; source: AuroraSource }
  | { op: string; [key: string]: unknown };

export interface AuroraDocument {
  root?: string;
  components: AuroraComponent[];
  sources?: Record<string, AuroraSource>;
}

export interface AuroraEnvelope {
  kind?: string;
  protocol?: string;
  catalog_version?: string;
  surface_id?: string;
  cursor?: number;
  base_cursor?: number;
  reset?: boolean;
  document?: {
    root?: string;
    components?: AuroraComponent[];
    sources?: Record<string, AuroraSource>;
  };
  patches?: AuroraPatch[];
}

export interface ExtractedSource {
  id?: string;
  title: string;
  url: string;
  publisher: string;
  summary?: string;
  publishedAt?: string;
  favicon?: string;
  docId?: string;
}

export interface RenderedAurora {
  markdown: string;
  sources: ExtractedSource[];
  followups: string[];
  hasPending: boolean;
}

export interface AuroraReducer {
  apply(envelope: AuroraEnvelope | undefined): AuroraDocument | null;
  current(): AuroraDocument | null;
}

function applyComponentPatch(components: AuroraComponent[], patch: AuroraPatch): AuroraComponent[] {
  if (
    patch.op === "append_text" &&
    typeof patch.id === "string" &&
    typeof patch.text === "string"
  ) {
    return components.map((comp) =>
      comp.id === patch.id
        ? { ...comp, text: `${typeof comp.text === "string" ? comp.text : ""}${patch.text}` }
        : comp,
    );
  }
  if (patch.op === "remove_component" && typeof patch.id === "string") {
    return components.filter((comp) => comp.id !== patch.id);
  }
  if (patch.op === "upsert_component") {
    const incoming = patch.component as AuroraComponent | undefined;
    if (!incoming || typeof incoming.id !== "string" || incoming.id === "") return components;
    const idx = components.findIndex((comp) => comp.id === incoming.id);
    if (idx < 0) return [...components, incoming];
    const next = [...components];
    next[idx] = incoming;
    return next;
  }
  return components;
}

function applySourcePatch(
  sources: Record<string, AuroraSource>,
  patch: AuroraPatch,
): Record<string, AuroraSource> {
  if (
    patch.op === "upsert_source" &&
    typeof patch.id === "string" &&
    patch.id !== "" &&
    typeof patch.source === "object" &&
    patch.source !== null
  ) {
    return { ...sources, [patch.id]: patch.source as AuroraSource };
  }
  return sources;
}

export function createAuroraReducer(): AuroraReducer {
  let cursor = -1;
  let root: string | undefined;
  let components: AuroraComponent[] | null = null;
  let sources: Record<string, AuroraSource> = {};

  const buildDoc = (): AuroraDocument => ({
    ...(root ? { root } : {}),
    components: components ?? [],
    ...(Object.keys(sources).length > 0 ? { sources: { ...sources } } : {}),
  });

  return {
    apply(envelope: AuroraEnvelope | undefined): AuroraDocument | null {
      if (!envelope) return null;

      if (envelope.reset) {
        root = undefined;
        components = null;
        sources = {};
        cursor = -1;
        if (!envelope.document) return null;
      }

      if (envelope.document) {
        root = envelope.document.root;
        components = [...(envelope.document.components ?? [])];
        sources = { ...(envelope.document.sources ?? {}) };
        cursor = typeof envelope.cursor === "number" ? envelope.cursor : cursor + 1;
        return buildDoc();
      }

      if (!components || !Array.isArray(envelope.patches)) return null;
      if (envelope.base_cursor !== undefined && envelope.base_cursor !== cursor) return null;
      if (envelope.patches.length === 0) {
        cursor = typeof envelope.cursor === "number" ? envelope.cursor : cursor;
        return null;
      }

      components = envelope.patches.reduce(applyComponentPatch, components);
      sources = envelope.patches.reduce(applySourcePatch, sources);
      cursor = typeof envelope.cursor === "number" ? envelope.cursor : cursor + 1;
      return buildDoc();
    },

    current(): AuroraDocument | null {
      return components ? buildDoc() : null;
    },
  };
}

function hostnameFallback(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function normalizeSource(raw: AuroraSource, fallbackId?: string): ExtractedSource | null {
  const url = typeof raw.url === "string" ? raw.url.trim() : "";
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title && !url) return null;
  const id = raw.id ?? fallbackId;
  const docId = raw.documentIdentity?.gsid || raw.documentIdentity?.originalId || undefined;
  return {
    ...(id ? { id } : {}),
    title: title || url,
    url,
    publisher: raw.publisher?.trim() || hostnameFallback(url),
    ...(raw.summary ? { summary: raw.summary } : {}),
    ...(raw.publishedAt ? { publishedAt: raw.publishedAt } : {}),
    ...(raw.publisherIconUrl ? { favicon: raw.publisherIconUrl } : {}),
    ...(docId ? { docId } : {}),
  };
}

export function extractSources(
  components: AuroraComponent[],
  sourcesMap?: Record<string, AuroraSource>,
): ExtractedSource[] {
  const seenIds = new Set<string>();
  const seenUrls = new Set<string>();
  const out: ExtractedSource[] = [];

  const push = (raw: AuroraSource, fallbackId?: string) => {
    const normalized = normalizeSource(raw, fallbackId);
    if (!normalized) return;
    if (!normalized.id && !normalized.url) return;
    if (normalized.id && seenIds.has(normalized.id)) return;
    if (normalized.url && seenUrls.has(normalized.url)) return;
    if (normalized.id) seenIds.add(normalized.id);
    if (normalized.url) seenUrls.add(normalized.url);
    out.push(normalized);
  };

  if (sourcesMap) {
    const sortedKeys = Object.keys(sourcesMap).sort((a, b) => {
      const na = Number(a);
      const nb = Number(b);
      if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
      if (Number.isFinite(na)) return -1;
      if (Number.isFinite(nb)) return 1;
      return a.localeCompare(b);
    });
    for (const key of sortedKeys) {
      const entry = sourcesMap[key];
      if (entry) push(entry, key);
    }
  }

  const walkComponentSources = (comp: AuroraComponent) => {
    if (Array.isArray(comp.sources)) {
      for (const s of comp.sources) push(s);
    }
    if (Array.isArray(comp.items)) {
      for (const item of comp.items) {
        if (typeof item === "object" && item !== null && Array.isArray(item.sources)) {
          for (const s of item.sources) push(s);
        }
      }
    }
    if (Array.isArray(comp.blocks)) {
      for (const child of comp.blocks) walkComponentSources(child);
    }
  };

  for (const comp of components) {
    walkComponentSources(comp);
  }

  return out;
}

function escapeTableCell(value: unknown): string {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, " ")
    .trim();
}

function escapeMarkdownBrackets(text: string): string {
  return text.replace(/([[\]])/g, "\\$1");
}

function formatNumber(n: number): string {
  return Number.isInteger(n) ? n.toLocaleString("en-US") : String(n);
}

const HEADING_PREFIX_BY_VARIANT: Readonly<Record<string, string>> = {
  h1: "#",
  h2: "##",
  h3: "###",
  h4: "####",
  h5: "#####",
  h6: "######",
};

const WIDGET_META_KEYS: Readonly<Record<string, true>> = {
  id: true,
  component: true,
  pending: true,
  title: true,
  variant: true,
  children: true,
  blocks: true,
  sources: true,
  sourceIds: true,
};

function renderWeatherWidget(comp: AuroraComponent): string {
  const location = typeof comp.location === "string" ? comp.location.trim() : "";
  const header = location ? `### 날씨 · ${location}` : "### 날씨";
  const parts: string[] = [];

  if (typeof comp.temperature === "number") parts.push(`기온 ${comp.temperature}°C`);
  if (typeof comp.feelsLike === "number") parts.push(`체감 ${comp.feelsLike}°C`);
  if (typeof comp.condition === "string" && comp.condition.trim()) {
    parts.push(`상태 ${comp.condition.trim()}`);
  }
  if (typeof comp.humidity === "number") parts.push(`습도 ${comp.humidity}%`);
  if (typeof comp.windSpeed === "number") {
    const dir =
      typeof comp.windDirection === "string" && comp.windDirection ? ` ${comp.windDirection}` : "";
    parts.push(`바람 ${comp.windSpeed}m/s${dir}`);
  }
  if (typeof comp.uvIndex === "number") parts.push(`자외선 ${comp.uvIndex}`);

  const lines: string[] = [header];
  if (parts.length > 0) lines.push(parts.join(" · "));

  const airQuality = comp.airQuality as
    | { items?: Array<{ kind?: string; value?: number; grade?: string }> }
    | undefined;
  if (Array.isArray(airQuality?.items) && airQuality.items.length > 0) {
    const aqParts = airQuality.items
      .filter((item) => item.kind && item.value !== undefined)
      .map((item) => {
        const label =
          item.kind === "pm10"
            ? "PM10"
            : item.kind === "pm25"
              ? "PM2.5"
              : String(item.kind).toUpperCase();
        return `${label} ${item.value}${item.grade ? ` (${item.grade})` : ""}`;
      });
    if (aqParts.length > 0) lines.push(`대기질: ${aqParts.join(", ")}`);
  }

  return lines.join("\n");
}

function renderFinanceWidget(comp: AuroraComponent): string {
  const name = typeof comp.name === "string" ? comp.name.trim() : "";
  const code = typeof comp.code === "string" ? comp.code.trim() : "";
  const market = typeof comp.market === "string" ? comp.market.trim() : "";
  const meta = [code, market].filter(Boolean).join(" · ");
  const header = name
    ? `### ${name}${meta ? ` (${meta})` : ""}`
    : meta
      ? `### 시세 (${meta})`
      : "### 금융 시세";

  const lines: string[] = [header];
  const unit = typeof comp.unit === "string" ? comp.unit : "";
  const priceParts: string[] = [];

  if (typeof comp.price === "number") {
    priceParts.push(`**${formatNumber(comp.price)}${unit}**`);
  }
  if (typeof comp.change === "number" || typeof comp.changeRate === "number") {
    const delta =
      typeof comp.change === "number"
        ? `${comp.change > 0 ? "+" : ""}${formatNumber(comp.change)}${unit}`
        : "";
    const rate =
      typeof comp.changeRate === "number"
        ? `${comp.changeRate > 0 ? "+" : ""}${comp.changeRate}%`
        : "";
    priceParts.push([delta, rate ? `(${rate})` : ""].filter(Boolean).join(" "));
  }
  if (priceParts.length > 0) lines.push(priceParts.join(" · "));

  const subParts: string[] = [];
  if (typeof comp.observedAt === "string" && comp.observedAt.trim()) {
    subParts.push(comp.observedAt.trim());
  }
  if (typeof comp.basis === "string" && comp.basis.trim()) {
    subParts.push(comp.basis.trim());
  }
  const sourceName = typeof comp.source === "string" ? comp.source.trim() : "";
  const sourceUrl =
    typeof comp.sourceUrl === "string" && comp.sourceUrl.trim()
      ? comp.sourceUrl.trim()
      : typeof comp.url === "string" && comp.url.trim()
        ? comp.url.trim()
        : "";
  if (sourceUrl) {
    subParts.push(`[${sourceName || sourceUrl}](${sourceUrl})`);
  } else if (sourceName) {
    subParts.push(sourceName);
  }
  if (subParts.length > 0) lines.push(subParts.join(" · "));

  return lines.join("\n");
}

function renderUnknownWidgetFallback(comp: AuroraComponent): string {
  const entries: string[] = [];
  for (const [key, val] of Object.entries(comp)) {
    if (Object.hasOwn(WIDGET_META_KEYS, key)) continue;
    if (typeof val === "string" && val.trim()) {
      entries.push(`- ${key}: ${val.trim()}`);
    } else if (typeof val === "number" && Number.isFinite(val)) {
      entries.push(`- ${key}: ${val}`);
    } else if (typeof val === "boolean") {
      entries.push(`- ${key}: ${val}`);
    }
  }
  if (entries.length === 0) return "";
  const heading = comp.title?.trim() ? `### ${comp.title.trim()}` : `### [${comp.component}]`;
  return `${heading}\n${entries.join("\n")}`;
}

function renderComponentNode(
  comp: AuroraComponent,
  byId: Map<string, AuroraComponent>,
  visited: Set<string>,
  followups: string[],
): string {
  if (comp.pending) return "";
  if (visited.has(comp.id)) return "";
  visited.add(comp.id);

  if (comp.component === "Button") {
    if (typeof comp.query === "string" && comp.query.trim() !== "") {
      followups.push(comp.query.trim());
    }
    return "";
  }

  const withHeading = (title: string | undefined, body: string): string => {
    const cleanTitle = title?.trim();
    const cleanBody = body.trim();
    if (cleanTitle && cleanBody) return `### ${cleanTitle}\n\n${cleanBody}`;
    if (cleanTitle) return `### ${cleanTitle}`;
    return cleanBody;
  };

  const renderNested = (): string => {
    const parts: string[] = [];
    if (Array.isArray(comp.children)) {
      for (const childId of comp.children) {
        const child = byId.get(childId);
        if (child) {
          const text = renderComponentNode(child, byId, visited, followups);
          if (text) parts.push(text);
        }
      }
    }
    if (Array.isArray(comp.blocks)) {
      for (const block of comp.blocks) {
        const text = renderComponentNode(block, byId, visited, followups);
        if (text) parts.push(text);
      }
    }
    return parts.join("\n\n");
  };

  switch (comp.component) {
    case "Column":
    case "Row":
    case "List":
      return withHeading(comp.title, renderNested());

    case "Text": {
      const text = typeof comp.text === "string" ? comp.text.trim() : "";
      const headingPrefix =
        typeof comp.variant === "string"
          ? HEADING_PREFIX_BY_VARIANT[comp.variant.toLowerCase()]
          : undefined;
      if (headingPrefix && text) {
        return withHeading(comp.title, `${headingPrefix} ${text}`);
      }
      return withHeading(comp.title, typeof comp.text === "string" ? comp.text : "");
    }

    case "TextList": {
      const cleaned = (comp.items ?? [])
        .map((item) => (typeof item === "string" ? item : (item?.text ?? "")).trim())
        .filter(Boolean);
      const lines = cleaned.map((clean, idx) =>
        comp.ordered ? `${idx + 1}. ${clean}` : `- ${clean}`,
      );
      return withHeading(comp.title, lines.join("\n"));
    }

    case "Table": {
      const cols = comp.columns ?? [];
      const rows = comp.rows ?? [];
      if (cols.length === 0) return "";
      const header = `| ${cols.map((c) => escapeTableCell(c.label || c.key)).join(" | ")} |`;
      const divider = `| ${cols.map(() => "---").join(" | ")} |`;
      const bodyRows = rows.map(
        (row) => `| ${cols.map((c) => escapeTableCell(row[c.key])).join(" | ")} |`,
      );
      return withHeading(comp.title, [header, divider, ...bodyRows].join("\n"));
    }

    case "Code": {
      const lang = typeof comp.language === "string" ? comp.language.trim() : "";
      const code = typeof comp.code === "string" ? comp.code : "";
      const backtickRuns = code.match(/`+/g) ?? [];
      const maxRun = backtickRuns.reduce((max, run) => Math.max(max, run.length), 0);
      const fence = "`".repeat(Math.max(3, maxRun + 1));
      return withHeading(comp.title, `${fence}${lang}\n${code}\n${fence}`);
    }

    case "Math": {
      const latex = typeof comp.latex === "string" ? comp.latex.trim() : "";
      return withHeading(comp.title, latex ? `$$${latex}$$` : "");
    }

    case "Image": {
      const lines = (comp.images ?? [])
        .filter((img) => img.url || img.alt)
        .map((img) => {
          const safeAlt = escapeMarkdownBrackets(img.alt ?? "");
          const imgMd = img.url ? `![${safeAlt}](${img.url})` : safeAlt;
          const linked = img.link && img.url ? `[${imgMd}](${img.link})` : imgMd;
          const caption = img.caption?.trim();
          return caption && caption !== img.alt?.trim() ? `${linked}\n*${caption}*` : linked;
        });
      return withHeading(comp.title, lines.join("\n"));
    }

    case "Card": {
      const lines: string[] = [];
      if (comp.title?.trim()) lines.push(`**${comp.title.trim()}**`);
      if (comp.description?.trim()) lines.push(comp.description.trim());
      for (const field of comp.fields ?? []) {
        if (field.label || field.value) {
          lines.push(`- ${field.label ?? ""}: ${field.value ?? ""}`.trim());
        }
      }
      const nested = renderNested();
      if (nested) lines.push(nested);
      return lines.join("\n");
    }

    case "FileCard": {
      const name = comp.name?.trim() || comp.file_id || "attachment";
      const sizeStr = typeof comp.size === "number" ? ` (${comp.size} bytes)` : "";
      const idStr = comp.file_id ? ` [file_id: ${comp.file_id}]` : "";
      return `[File] ${name}${sizeStr}${idStr}`;
    }

    case "Weather":
      return renderWeatherWidget(comp);

    case "Finance":
      return renderFinanceWidget(comp);

    case "Chart":
      return comp.title?.trim() ? `[Chart] ${comp.title.trim()}` : "";

    default: {
      if (typeof comp.text === "string" && comp.text.trim()) {
        return withHeading(comp.title, comp.text);
      }
      const nested = renderNested();
      if (nested) return nested;
      return renderUnknownWidgetFallback(comp);
    }
  }
}

export function renderAuroraDocument(
  doc: AuroraDocument | null,
  fallbackText?: string,
): RenderedAurora {
  if (!doc || doc.components.length === 0) {
    return {
      markdown: fallbackText?.trim() ?? "",
      sources: doc?.sources ? extractSources([], doc.sources) : [],
      followups: [],
      hasPending: false,
    };
  }

  const byId = new Map<string, AuroraComponent>();
  for (const comp of doc.components) {
    byId.set(comp.id, comp);
  }

  const visited = new Set<string>();
  const followups: string[] = [];
  const rootId = doc.root ?? "root";
  const rootComp = byId.get(rootId);

  let markdown = "";
  if (rootComp) {
    markdown = renderComponentNode(rootComp, byId, visited, followups);
  } else {
    markdown = doc.components
      .map((comp) => renderComponentNode(comp, byId, visited, followups))
      .filter(Boolean)
      .join("\n\n");
  }

  // Also sweep any follow-up Buttons not reachable from root
  for (const comp of doc.components) {
    if (
      !visited.has(comp.id) &&
      comp.component === "Button" &&
      typeof comp.query === "string" &&
      comp.query.trim() !== ""
    ) {
      followups.push(comp.query.trim());
    }
  }

  const uniqueFollowups = [...new Set(followups)];
  const trimmed = markdown.trim();

  return {
    markdown: trimmed || fallbackText?.trim() || "",
    sources: extractSources(doc.components, doc.sources),
    followups: uniqueFollowups,
    hasPending: doc.components.some((c) => c.pending === true),
  };
}
