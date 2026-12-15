// A private LSP connection over in-process JSON-RPC. No shell, plugins, project
// tsconfig, auto-installation, or host filesystem fallbacks for module resolution.
import { PassThrough } from "node:stream";
import path from "node:path";
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node.js";

const uriFor = name => "file://" + name.split("/").map(encodeURIComponent).join("/");
const fileFor = uri => decodeURIComponent(new URL(uri).pathname);
const methods = { definition: "textDocument/definition", references: "textDocument/references" };

export class LocalLsp {
  constructor(ts) {
    this.ts = ts;
    this.documents = new Map();
    this.version = 0;
    const requests = new PassThrough();
    const responses = new PassThrough();
    this.client = createMessageConnection(new StreamMessageReader(responses), new StreamMessageWriter(requests));
    this.server = createMessageConnection(new StreamMessageReader(requests), new StreamMessageWriter(responses));
    const docs = this.documents;
    this.service = ts.createLanguageService({
      getCompilationSettings: () => ({
        target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
        jsx: ts.JsxEmit.Preserve, allowJs: true, checkJs: true, noLib: true, types: [], allowNonTsExtensions: true,
      }),
      getCurrentDirectory: () => "/project",
      getDefaultLibFileName: () => "lib.d.ts",
      getScriptFileNames: () => [...docs.keys()],
      getProjectVersion: () => String(this.version),
      getScriptVersion: name => String(docs.get(name)?.version ?? 0),
      getScriptSnapshot: name => docs.get(name)?.snapshot,
      fileExists: name => docs.has(name),
      readFile: name => docs.get(name)?.text,
      readDirectory: () => [],
    });
    this.server.onRequest("initialize", () => ({ capabilities: {
      definitionProvider: true, referencesProvider: true, textDocumentSync: 1,
    }}));
    this.server.onRequest("shutdown", () => null);
    this.server.onNotification("textDocument/didClose", ({textDocument}) => {
      docs.delete(fileFor(textDocument.uri));
      this.version++;
    });
    const update = (uri, text) => {
      docs.set(fileFor(uri), { text, version: ++this.version, snapshot: ts.ScriptSnapshot.fromString(text) });
    };
    this.server.onNotification("textDocument/didOpen", ({textDocument: doc}) => update(doc.uri, doc.text));
    this.server.onNotification("textDocument/didChange", ({textDocument, contentChanges}) =>
      update(textDocument.uri, contentChanges[0].text));
    for (const [kind, method] of Object.entries(methods)) {
      this.server.onRequest(method, params => this.locations(kind, params));
    }
    this.server.listen();
    this.client.listen();
  }

  static async open() {
    const { default: ts } = await import("typescript");
    const instance = new LocalLsp(ts);
    await instance.client.sendRequest("initialize", { processId: null, rootUri: "file:///project", capabilities: {} });
    await instance.client.sendNotification("initialized", {});
    return instance;
  }

  locations(kind, {textDocument, position, context}) {
    const name = fileFor(textDocument.uri);
    const source = this.service.getProgram()?.getSourceFile(name);
    if (!source || !this.documents.has(name)) throw new Error("Document unavailable.");
    const starts = source.getLineStarts();
    const start = starts[position.line];
    if (start === undefined || position.character < 0 || start + position.character >=
      (starts[position.line + 1] ?? source.text.length)) throw new Error("Position outside document.");
    const offset = start + position.character;
    const hits = kind === "definition" ? this.service.getDefinitionAtPosition(name, offset) :
      this.service.getReferencesAtPosition(name, offset);
    const locations = [];
    for (const hit of hits ?? []) {
      if (!this.documents.has(hit.fileName) || (!context?.includeDeclaration && hit.isDefinition)) continue;
      const file = this.service.getProgram().getSourceFile(hit.fileName);
      const { start, length } = hit.textSpan;
      locations.push({ uri: uriFor(hit.fileName), range: {
        start: file.getLineAndCharacterOfPosition(start), end: file.getLineAndCharacterOfPosition(start + length),
      }});
    }
    return locations;
  }

  async query(files, {path: rel, line, column, kind = "definition", limit = 20}) {
    if (!files.has(rel) || !Object.hasOwn(methods, kind)) throw new Error("Expected an indexed JS/TS path and supported LSP request.");
    const nameFor = file => path.posix.join("/project", file);
    const live = new Set([...files.keys()].map(nameFor));
    for (const name of [...this.documents.keys()]) {
      if (!live.has(name)) await this.client.sendNotification("textDocument/didClose", {textDocument: {uri: uriFor(name)}});
    }
    for (const [file, text] of files) {
      const name = nameFor(file);
      const prior = this.documents.get(name);
      if (prior?.text === text) continue;
      const uri = uriFor(name);
      if (prior) {
        await this.client.sendNotification("textDocument/didChange", {
          textDocument: { uri, version: prior.version + 1 }, contentChanges: [{ text }],
        });
      } else {
        await this.client.sendNotification("textDocument/didOpen", {textDocument: {
          uri, text, version: 1, languageId: /\.[cm]?tsx?$/i.test(file) ? "typescript" : "javascript",
        }});
      }
    }
    const hits = await this.client.sendRequest(methods[kind], { textDocument: {uri: uriFor(nameFor(rel))},
      position: {line: line - 1, character: column - 1}, context: {includeDeclaration: true} });
    return hits.slice(0, limit).map(({uri, range}) =>
      fileFor(uri).slice("/project/".length) + ":" + (range.start.line + 1) + ":" + (range.start.character + 1));
  }

  async close() {
    try {
      await this.client.sendRequest("shutdown");
      await this.client.sendNotification("exit");
    } finally {
      this.client.dispose();
      this.server.dispose();
      this.service.dispose();
      this.documents.clear();
    }
  }
}
