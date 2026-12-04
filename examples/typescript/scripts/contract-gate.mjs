// Static TypeScript/JavaScript metric contract checks; never execute registry source.
// The native TypeScript 7 CLI does not expose the legacy JavaScript AST API.
import ts from "typescript-ast";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { resolve, relative, join } from "node:path";
import { pathToFileURL } from "node:url";

const factories = new Set(["counter", "gauge", "latency", "resource", "failureCounter"]);
const identityFields = new Set(["kind", "unit", "purpose", "attributes", "required", "boundariesSeconds", "histogramBoundaries"]);
const emissions = new Set(["counter", "gauge", "histogram", "latency", "failure"]);
const sourceFile = path => /\.[cm]?[jt]sx?$/.test(path) && !/\.test\./.test(path) && !path.endsWith("metric-emitter.ts");
const literal = node => node && ts.isStringLiteralLike(node) ? node.text : undefined;
const printer = ts.createPrinter({ removeComments: true });
const isLoop = node => ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node);
function fieldsOf(node) {
  return new Map(node && ts.isObjectLiteralExpression(node) ? node.properties.filter(ts.isPropertyAssignment)
    .filter(p => ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name))
    .map(p => [p.name.text, p.initializer]) : []);
}

export function analyze(path, source) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const findings = [], registry = new Map(), symbols = new Map(), bindings = new Map();
  const report = (code, node, message) => findings.push({ code, path, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, message });
  for (const statement of file.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const d of statement.declarationList.declarations) {
      if (ts.isIdentifier(d.name) && d.initializer) bindings.set(d.name.text, d.initializer);
    }
  }
  function canonical(node, seen = new Set()) {
    // Scanner removes formatting and comments; local referenced constants are included.
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard,
      printer.printNode(ts.EmitHint.Expression, node, file));
    const tokens = [];
    for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan())
      tokens.push([kind, ts.isStringLiteralLike(node) && kind === ts.SyntaxKind.StringLiteral ? node.text : scanner.getTokenText()]);
    const deps = {};
    function visit(child) {
      if (ts.isIdentifier(child) && bindings.has(child.text) && !seen.has(child.text)) {
        deps[child.text] = canonical(bindings.get(child.text), new Set([...seen, child.text]));
      }
      ts.forEachChild(child, visit);
    }
    visit(node);
    return [tokens, Object.fromEntries(Object.entries(deps).sort(([a], [b]) => a.localeCompare(b)))];
  }
  for (const [symbol, node] of bindings) {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)
      || node.expression.expression.getText(file) !== "MetricDef" || !factories.has(node.expression.name.text)) continue;
    const fields = fieldsOf(node.arguments[0]);
    const name = literal(fields.get("name"));
    if (!name) { report("CW019", node, "metric name must be a literal"); continue; }
    const identity = JSON.stringify([node.expression.name.text,
      [...fields].filter(([key]) => identityFields.has(key)).sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => [key, canonical(value)])]);
    if (registry.has(name)) report("CW010", node, "duplicate metric " + name);
    registry.set(name, { identity, deprecated: fields.get("deprecated")?.kind === ts.SyntaxKind.TrueKeyword, path, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1 });
    symbols.set(symbol, literal(fields.get("loopPolicy")) ?? "aggregate_only");
  }
  function visit(node, inLoop = false) {
    const nested = inLoop || isLoop(node);
    if (nested && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && emissions.has(node.expression.name.text) && /(?:^|\.)emitter$/i.test(node.expression.expression.getText(file))) {
      const first = node.arguments[0];
      const policy = first && ts.isIdentifier(first) ? symbols.get(first.text) : undefined;
      const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line;
      const allowed = source.split(/\r?\n/)[line]?.includes("instrumentation: loop-allowed");
      if (policy === "forbidden" || (policy !== "allowed" && !allowed))
        report("CW009", node, "aggregate metric values emitted inside loops");
    }
    ts.forEachChild(node, child => visit(child, nested));
  }
  visit(file);
  return { registry, findings };
}

export function compare(previous, current) {
  const findings = [];
  for (const [name, old] of previous) {
    const next = current.get(name);
    if (!next && !old.deprecated) findings.push({ ...old, code: "CW021", message: "metric " + name + " removed without prior deprecation" });
    else if (next && old.identity !== next.identity) findings.push({ ...next, code: "CW020", message: "metric " + name + " identity changed; create a versioned name" });
  }
  return findings;
}

function files(path) {
  if (!statSync(path).isDirectory()) return sourceFile(path) ? [path] : [];
  return readdirSync(path, { withFileTypes: true }).flatMap(entry =>
    ["node_modules", ".git", "dist", "test", "tests"].includes(entry.name) ? [] : files(join(path, entry.name)));
}
function git(...args) { return execFileSync("git", args, { encoding: "utf8" }); }

function main(args) {
  const index = args.indexOf("--baseline");
  const baseline = index >= 0 ? args.splice(index, 2)[1] : undefined;
  if (index >= 0 && !baseline) throw new Error("--baseline requires a Git ref");
  const roots = args.length ? args : ["src"];
  const current = new Map(), previous = new Map(), findings = [];
  function collect(target, path, source, check) {
    const result = analyze(path, source);
    if (check) findings.push(...result.findings);
    for (const [name, value] of result.registry) {
      if (check && target.has(name)) findings.push({ ...value, code: "CW010", message: "duplicate metric " + name });
      target.set(name, value);
    }
  }
  for (const path of roots.flatMap(files)) collect(current, path, readFileSync(path, "utf8"), true);
  if (baseline) {
    const repo = git("rev-parse", "--show-toplevel").trim();
    const paths = roots.map(path => relative(repo, resolve(path)));
    const oldPaths = git("-C", repo, "ls-tree", "-r", "--name-only", baseline, "--", ...paths).trim().split("\n").filter(Boolean);
    for (const path of oldPaths.filter(sourceFile)) collect(previous, path, git("-C", repo, "show", baseline + ":" + path), false);
    findings.push(...compare(previous, current));
  }
  for (const f of findings) process.stderr.write(f.path + ":" + f.line + ": " + f.code + " " + f.message + "\n");
  if (findings.length) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2));
