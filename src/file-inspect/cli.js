// `agent-hub inspect`: shows what is in a binary file, as the inspect_file tool does for agents.
import { existsSync, realpathSync } from "node:fs";
import { parse, resolve } from "node:path";
import { parseArgs } from "node:util";
import { pluginParsers } from "../plugins/extensions.js";
import { MAX_ROWS, inspectFile } from "./index.js";

const USAGE = `Usage: agent-hub inspect FILE [ENTRY] [--offset N] [--limit N]

  FILE         an archive, database, document, picture, program or game file
  ENTRY        a file or table inside it; "a.zip!b.txt" for one inside another
  --offset N   first row to show
  --limit N    how many rows to show (up to ${MAX_ROWS})`;

/** The whole drive, so private folders anywhere on the way are refused. On macOS /tmp and /var lie in /private, which holds no keys. */
function outerFolder(file) {
  return process.platform === "darwin" && file.startsWith("/private/") ? "/private" : parse(file).root;
}

/** Returns the exit code: 0 ok, 1 failed, 2 wrong usage. */
export function inspectCommand(args, { stateDir, cwd = process.cwd(), stdout = process.stdout, stderr = process.stderr }) {
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({
      args, allowPositionals: true, options: { offset: { type: "string" }, limit: { type: "string" }, help: { type: "boolean", short: "h" } },
    }));
    if (values.help) {
      stdout.write(`${USAGE}\n`);
      return 0;
    }
    if (positionals.length < 1 || positionals.length > 2) throw new Error("Name one file and at most one entry.");
    for (const name of ["offset", "limit"]) {
      if (values[name] !== undefined && !/^\d{1,15}$/.test(values[name])) throw new Error(`--${name} must be a whole number.`);
    }
  } catch (error) {
    stderr.write(`${error.message}\n${USAGE}\n`);
    return 2;
  }
  let file = resolve(cwd, positionals[0]);
  const rows = Object.fromEntries(["offset", "limit"].filter((name) => values[name] !== undefined).map((name) => [name, Number(values[name])]));
  try {
    // A Windows short name such as ADMINI~1 could hide a private folder, so the path is checked in its full form.
    if (existsSync(file)) file = realpathSync.native(file);
    stdout.write(`${inspectFile({ root: outerFolder(file), path: file, entry: positionals[1], ...rows, plugins: pluginParsers(stateDir) })}\n`);
    return 0;
  } catch (error) {
    stderr.write(`${error?.message || error}\n`);
    return 1;
  }
}
