/**
 * What the testing tools see of the active project: its files, their text as it is on disk now, and a graph in which files
 * that changed since the last index refresh count with their current imports.
 */
export function projectView({ db, rootReal, session, readLive, nameAllowed, graphAllowed, getGraph, buildGraphWith }, getAst) {
  const selectRow = db.prepare("SELECT size, mtime_ns, ctime_ns, dev, ino FROM files WHERE rel_path = ?");
  const files = new Set(db.prepare("SELECT rel_path FROM files ORDER BY rel_path").all().map((row) => row.rel_path).filter(nameAllowed));
  const readText = (path) => {
    if (!nameAllowed(path)) return null;
    const live = readLive(path, selectRow.get(path));
    return live.ok ? live.text : null;
  };
  return {
    root: rootReal,
    files,
    readText,
    isNamed: nameAllowed,
    /** newPaths: files the index may not know yet. */
    async graphWith(newPaths) {
      const live = new Map();
      for (const path of new Set([...files, ...newPaths])) {
        if (files.has(path) && graphAllowed(path)) continue;
        const text = readText(path);
        const parsed = text === null ? null : await (await getAst(session)).analyze(path, text);
        live.set(path, parsed && { symbols: parsed.symbols, relations: parsed.relations });
      }
      return live.size ? buildGraphWith(live) : getGraph();
    },
  };
}
