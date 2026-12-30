import fs from "node:fs";
import { basename, join } from "node:path";
import {
  hubVersion,
  nativeSearchFilename,
  nativeUiFilename,
} from "../../../native-files.js";
import {
  installNativeBundle,
  isRealDirectory,
  nativeFilesCurrent,
  readNativeBundle,
  removeStaleNativeFolders,
  staleNativeFolders,
} from "../../native-bundle.js";
import { downloadVerified } from "../../self-update.js";
import { hash } from "../../platform.js";

function withPeriod(text) {
  const value = String(text ?? "").trim() || "Native files could not be installed.";
  return /[.!?]$/.test(value) ? value : value + ".";
}

function reportSkipped(ctx, skipped, platform, arch) {
  const addonName = nativeSearchFilename(platform, arch);
  const windowName = nativeUiFilename(platform);
  for (const name of Array.isArray(skipped) ? skipped : []) {
    if (name === addonName) {
      ctx.report("native", "Native search cannot run here. JavaScript search is used instead.", "info");
    } else if (name === windowName) {
      ctx.report(
        "native",
        "The Harness Hub window cannot run here. The browser window is used instead.",
        "info",
      );
    } else if (typeof name === "string" && name.length > 0) {
      ctx.report("native", name + " cannot run here and is not used.", "info");
    }
  }
}

function skippedInInstalledFolder(hubRoot, version) {
  try {
    const raw = fs.readFileSync(join(hubRoot, "native", version, "bundle.json"), "utf8");
    const record = JSON.parse(raw);
    return Array.isArray(record?.skipped) ? record.skipped : [];
  } catch {
    return [];
  }
}

export function plan(ctx) {
  const hubRoot = ctx.root;
  const platform = ctx.platform ?? process.platform;
  const arch = ctx.arch ?? process.arch;
  const env = ctx.env ?? process.env;
  if (env?.AGENT_HUB_NATIVE === "0") {
    ctx.report("native", "Native files are turned off", "info");
    return;
  }
  let bundle;
  try {
    bundle = readNativeBundle(hubRoot, { platform, arch });
  } catch (error) {
    ctx.report(
      "native",
      withPeriod(error?.message) + " JavaScript search and the browser window are used.",
      "warning",
    );
    return;
  }
  if (bundle === null) {
    const version = hubVersion(hubRoot);
    const others = version ? staleNativeFolders(hubRoot, version).map((folder) => basename(folder)).filter((name) => !name.startsWith(".")) : [];
    if (version && isRealDirectory(join(hubRoot, "native", version))) {
      ctx.report("native", "Native files built on this computer are in use", "info");
    } else if (others.length) {
      // A checkout after a version change: everything still works, only slower and in the browser, so nobody would notice.
      ctx.report(
        "native",
        `The native files here were built for ${others.join(" and ")}, but this copy is ${version}. JavaScript search and the ` +
          "browser window are used until you run: npm run build:native -- --install",
        "warning",
      );
    } else {
      ctx.report(
        "native",
        "No prebuilt native files for this copy. JavaScript search and the browser window are used.",
        "info",
      );
    }
    return;
  }
  if (bundle.unsupported) {
    ctx.report(
      "native",
      "No prebuilt native files for this system. JavaScript search and the browser window are used.",
      "info",
    );
    return;
  }
  // A repair tries again a program that could not run before.
  if (nativeFilesCurrent(hubRoot, bundle, { retrySkipped: ctx.action === "repair" })) {
    ctx.report("native", "Native search and window installed", "info");
    reportSkipped(ctx, skippedInInstalledFolder(hubRoot, bundle.version), platform, arch);
    if (staleNativeFolders(hubRoot, bundle.version).length > 0) {
      ctx.task("native", "Remove native files of older versions", () =>
        removeStaleNativeFolders(hubRoot, bundle.version),
      );
    }
    return;
  }
  const megabytes = (bundle.size / (1024 * 1024)).toFixed(1);
  const archive = typeof env?.AGENT_HUB_NATIVE_ARCHIVE === "string" ? env.AGENT_HUB_NATIVE_ARCHIVE.trim() : "";
  const label = archive
    ? "Verify and install native search and window from AGENT_HUB_NATIVE_ARCHIVE"
    : `Download and verify native search and window (${megabytes} MB)`;
  ctx.task("native", label, async () => {
    try {
      let bytes;
      if (archive) {
        let size;
        try {
          size = fs.statSync(archive).size;
        } catch {
          throw new Error("Cannot read the native bundle archive.");
        }
        if (size !== bundle.size) throw new Error("The native bundle does not match its pinned size.");
        try {
          bytes = fs.readFileSync(archive);
        } catch {
          throw new Error("Cannot read the native bundle archive.");
        }
        if (bytes.length !== bundle.size)
          throw new Error("The native bundle does not match its pinned size.");
        if (hash(bytes) !== bundle.sha256)
          throw new Error("The native bundle failed its integrity check.");
      } else {
        const url =
          "https://github.com/when27/agent-hub/releases/download/v" +
          bundle.version +
          "/" +
          bundle.file;
        ctx.progress?.("Downloading native files…", 74);
        bytes = await downloadVerified({
          url,
          sha256: bundle.sha256,
          maxBytes: bundle.size,
          fetch: ctx.fetch ?? globalThis.fetch,
          label: "native bundle",
          onProgress: ({ loaded, total }) => {
            const denom = total || bundle.size;
            const ratio = denom > 0 ? Math.min(1, loaded / denom) : 0;
            ctx.progress?.("Downloading native files…", 74 + Math.round(ratio * 18));
          },
        });
        // The pin is the exact size, while the download only checks that it is not larger.
        if (bytes.length !== bundle.size)
          throw new Error("The native bundle does not match its pinned size.");
      }
      ctx.progress?.("Installing native files…", 94);
      const result = await installNativeBundle({
        hubRoot,
        version: bundle.version,
        bytes,
        sha256: bundle.sha256,
        platform,
        arch,
        probe: ctx.nativeProbe,
      });
      ctx.report("native", "Installed native files: " + result.installed.join(", "), "info");
      reportSkipped(ctx, result.skipped, platform, arch);
    } catch (error) {
      ctx.report(
        "native",
        withPeriod(error?.message) +
          " JavaScript search and the browser window are used. Run agent-hub repair to try again.",
        "warning",
      );
    }
  });
}
