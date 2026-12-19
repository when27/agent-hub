// Settings view and Changelog view (safe DOM-only Markdown parser).
// Links in the changelog with https: are shown as text with their address, never clickable.

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const SETTING_GROUPS = [
  {
    title: "Window",
    items: [
      {
        key: "open",
        label: "Open the window",
        desc: "When Harness Hub should open automatically.",
        type: "select",
        options: [
          { value: "prompt", label: "When I prompt a harness" },
          { value: "helpers", label: "When helpers run" },
          { value: "never", label: "Only by hand" },
        ],
      },
      {
        key: "reopen",
        label: "After I close it",
        desc: "Whether closing the window keeps it closed for that chat.",
        type: "select",
        options: [
          { value: "new-chat", label: "Stay closed for that chat" },
          { value: "prompt", label: "Open again at my next prompt" },
        ],
      },
      {
        key: "closeWithHarnesses",
        label: "Close when all harnesses are closed",
        desc: "Automatically exit after no recognised harness or helper is running.",
        type: "toggle",
      },
      {
        key: "alwaysOnTop",
        label: "Always on top",
        desc: "Keep this window above other normal windows.",
        type: "toggle",
        requiresPin: true,
      },
    ],
  },
  {
    title: "Appearance",
    items: [
      {
        key: "theme",
        label: "Theme",
        desc: "Follow your system appearance or choose light or dark.",
        type: "select",
        options: [
          { value: "system", label: "System" },
          { value: "light", label: "Light" },
          { value: "dark", label: "Dark" },
        ],
      },
      {
        key: "show",
        label: "Show helpers",
        desc: "Which helpers appear on the canvas by default.",
        type: "select",
        options: [
          { value: "task", label: "Current task" },
          { value: "active", label: "Running" },
          { value: "all", label: "All" },
        ],
      },
      {
        key: "minimap",
        label: "Minimap",
        desc: "Show the overview map in the bottom-left corner of the canvas.",
        type: "toggle",
      },
    ],
  },
];

export function renderSettingsView(root, { settings, canPin, onSaveSetting }) {
  const focusedId = root.contains(document.activeElement) ? document.activeElement.id : "";
  root.textContent = "";
  const errorBox = el("div", "settings-error hidden");
  root.appendChild(errorBox);

  const showError = (msg) => {
    if (!msg) {
      errorBox.classList.add("hidden");
      errorBox.textContent = "";
    } else {
      errorBox.textContent = msg;
      errorBox.classList.remove("hidden");
    }
  };

  for (const group of SETTING_GROUPS) {
    const visibleItems = group.items.filter((item) => !item.requiresPin || canPin);
    if (visibleItems.length === 0) continue;

    const card = el("section", "settings-group");
    card.appendChild(el("h2", "settings-group-title", group.title));

    for (const item of visibleItems) {
      const row = el("div", "setting-row");
      const copy = el("div", "setting-copy");
      const labelId = `setting-${item.key}`;
      const label = el("label", "setting-label", item.label);
      label.setAttribute("for", labelId);
      copy.appendChild(label);
      copy.appendChild(el("div", "setting-desc", item.desc));
      row.appendChild(copy);

      const control = el("div", "setting-control");
      if (item.type === "select") {
        const select = document.createElement("select");
        select.id = labelId;
        for (const opt of item.options) {
          const o = document.createElement("option");
          o.value = opt.value;
          o.textContent = opt.label;
          if (settings[item.key] === opt.value) o.selected = true;
          select.appendChild(o);
        }
        select.addEventListener("change", async () => {
          const prev = settings[item.key];
          const next = select.value;
          showError("");
          const err = await onSaveSetting(item.key, next);
          if (err) {
            select.value = prev;
            showError(err);
          }
        });
        control.appendChild(select);
      } else {
        const input = document.createElement("input");
        input.type = "checkbox";
        input.id = labelId;
        input.checked = Boolean(settings[item.key]);
        input.addEventListener("change", async () => {
          const prev = Boolean(settings[item.key]);
          const next = input.checked;
          showError("");
          const err = await onSaveSetting(item.key, next);
          if (err) {
            input.checked = prev;
            showError(err);
          }
        });
        control.appendChild(input);
      }
      row.appendChild(control);
      card.appendChild(row);
    }

    root.appendChild(card);
  }
  if (focusedId) document.getElementById(focusedId)?.focus();
}

function appendInline(parent, text) {
  let i = 0;
  let buf = "";
  const flush = () => {
    if (buf) {
      parent.appendChild(document.createTextNode(buf));
      buf = "";
    }
  };

  while (i < text.length) {
    const ch = text[i];

    if (ch === "`") {
      const close = text.indexOf("`", i + 1);
      if (close !== -1) {
        flush();
        parent.appendChild(el("code", "", text.slice(i + 1, close)));
        i = close + 1;
        continue;
      }
    }

    if (ch === "[") {
      const mid = text.indexOf("](", i + 1);
      if (mid !== -1) {
        const end = text.indexOf(")", mid + 2);
        if (end !== -1) {
          const label = text.slice(i + 1, mid);
          const url = text.slice(mid + 2, end).trim();
          flush();
          if (url.toLowerCase().startsWith("https:")) {
            const span = el("span", "md-link-text", label ? `${label} (${url})` : url);
            parent.appendChild(span);
          } else {
            parent.appendChild(document.createTextNode(label || url));
          }
          i = end + 1;
          continue;
        }
      }
    }

    if (ch === "*" && text[i + 1] === "*") {
      const close = text.indexOf("**", i + 2);
      if (close !== -1 && close > i + 2) {
        flush();
        const strong = document.createElement("strong");
        appendInline(strong, text.slice(i + 2, close));
        parent.appendChild(strong);
        i = close + 2;
        continue;
      }
    }

    buf += ch;
    i += 1;
  }
  flush();
}

export function renderMarkdownToDom(markdown, installedVersion = "") {
  const container = el("div", "md");
  const versions = [];
  const lines = String(markdown || "").replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  let headingSeq = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fence = /^(`{3,}|~{3,})/.exec(line.trim());
    if (fence) {
      const mark = fence[1];
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith(mark)) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      const pre = document.createElement("pre");
      pre.appendChild(el("code", "", codeLines.join("\n")));
      container.appendChild(pre);
      continue;
    }

    // Headings
    const hMatch = /^(#{1,6})\s+(.*)$/.exec(line);
    if (hMatch) {
      const level = hMatch[1].length;
      const text = hMatch[2].trim();
      const h = document.createElement(`h${level}`);
      appendInline(h, text);
      if (level === 2) {
        headingSeq += 1;
        const id = `cl-v-${headingSeq}`;
        h.id = id;
        const verMatch = /^(\d+\.\d+\.\d+)/.exec(text);
        const label = verMatch ? verMatch[1] : text;
        const isInstalled = Boolean(installedVersion && (label === installedVersion || text.startsWith(installedVersion)));
        if (isInstalled) {
          h.appendChild(el("span", "version-badge", "installed"));
        }
        versions.push({ id, label, installed: isInstalled });
      }
      container.appendChild(h);
      i += 1;
      continue;
    }

    // Lists
    const ulMatch = /^\s*[-*+]\s+(.*)$/.exec(line);
    const olMatch = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ulMatch || olMatch) {
      const isOrdered = Boolean(olMatch);
      const list = document.createElement(isOrdered ? "ol" : "ul");
      while (i < lines.length) {
        const m = isOrdered
          ? /^\s*\d+[.)]\s+(.*)$/.exec(lines[i])
          : /^\s*[-*+]\s+(.*)$/.exec(lines[i]);
        if (!m) break;
        const li = document.createElement("li");
        appendInline(li, m[1]);
        list.appendChild(li);
        i += 1;
      }
      container.appendChild(list);
      continue;
    }

    // Paragraph
    const para = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^(`{3,}|~{3,})/.test(lines[i].trim()) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i])
    ) {
      para.push(lines[i]);
      i += 1;
    }
    const p = document.createElement("p");
    appendInline(p, para.join(" "));
    container.appendChild(p);
  }

  return { container, versions };
}

export async function loadChangelogView(root, fallbackVersion = "") {
  root.textContent = "";
  root.appendChild(el("div", "insp-box", "Loading changelog…"));

  let data;
  try {
    const res = await fetch("/changelog", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    data = await res.json();
  } catch (err) {
    root.textContent = "";
    root.appendChild(el("div", "settings-error", `Could not load changelog: ${err.message || "network error"}`));
    return;
  }

  const version = typeof data?.version === "string" ? data.version : fallbackVersion;
  const markdown = typeof data?.markdown === "string" ? data.markdown : "";
  const { container, versions } = renderMarkdownToDom(markdown, version);

  root.textContent = "";
  const layout = el("div", "changelog-layout");

  const toc = el("nav", "changelog-toc");
  toc.setAttribute("aria-label", "Versions");
  for (const v of versions) {
    const btn = el("button", "toc-item");
    btn.type = "button";
    btn.appendChild(el("span", "", v.label));
    if (v.installed) btn.appendChild(el("span", "toc-badge", "current"));
    btn.addEventListener("click", () => {
      const target = document.getElementById(v.id);
      if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
    });
    toc.appendChild(btn);
  }

  const body = el("article", "changelog-body");
  body.appendChild(container);
  layout.appendChild(toc);
  layout.appendChild(body);
  root.appendChild(layout);
}
