#!/usr/bin/env node
/**
 * Layer 1 dead-code reachability gate for frontend/app.js.
 * Uses the TypeScript JS AST parser to compute exact top-level function reachability
 * from top-level statements/exports (e.g., init()), and asserts:
 *  1) 0 unreachable top-level functions in frontend/app.js
 *  2) None of the deleted legacy Study / old Dashboard / old Project UI symbols remain.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ts = require("typescript");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appPath = path.join(root, "frontend", "app.js");
const source = fs.readFileSync(appPath, "utf8");

const FORBIDDEN_LEGACY_SYMBOLS = [
  "data-project-workspace",
  "data-global-quotes",
  "data-keyword-brief",
  "renderStudy",
  "renderDashboard",
  "renderNotes",
  "createProjectWorkspace",
  "bindStudyTools",
  "getDemoBooks",
];

const foundLegacy = FORBIDDEN_LEGACY_SYMBOLS.filter((sym) => source.includes(sym));

const sf = ts.createSourceFile(appPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

const functions = new Map();
const rootNodes = [];

for (const stmt of sf.statements) {
  if (ts.isFunctionDeclaration(stmt) && stmt.name) {
    const isExported = Boolean(stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
    functions.set(stmt.name.text, { node: stmt, isExported });
  } else {
    rootNodes.push(stmt);
  }
}

function collectIdentifierRefs(node, refs) {
  function visit(n) {
    if (ts.isIdentifier(n)) {
      // Ignore property access names like obj.foo (where n is .name of PropertyAccessExpression)
      const parent = n.parent;
      if (parent && ts.isPropertyAccessExpression(parent) && parent.name === n) {
        return;
      }
      // Ignore non-shorthand property assignment keys like { foo: bar }
      if (parent && ts.isPropertyAssignment(parent) && parent.name === n) {
        return;
      }
      // Ignore function's own declaration name
      if (parent && ts.isFunctionDeclaration(parent) && parent.name === n) {
        return;
      }
      refs.add(n.text);
    }
    ts.forEachChild(n, visit);
  }
  visit(node);
}

const reachable = new Set();
const queue = [];

const rootRefs = new Set();
for (const node of rootNodes) {
  collectIdentifierRefs(node, rootRefs);
}

for (const [name, info] of functions.entries()) {
  if (info.isExported || rootRefs.has(name)) {
    reachable.add(name);
    queue.push(name);
  }
}

while (queue.length > 0) {
  const name = queue.shift();
  const info = functions.get(name);
  if (!info) continue;
  const refs = new Set();
  collectIdentifierRefs(info.node, refs);
  for (const ref of refs) {
    if (functions.has(ref) && !reachable.has(ref)) {
      reachable.add(ref);
      queue.push(ref);
    }
  }
}

const unreachable = [...functions.keys()].filter((name) => !reachable.has(name));

const report = {
  totalFunctions: functions.size,
  reachableCount: reachable.size,
  unreachableCount: unreachable.length,
  unreachable,
  foundLegacy,
};

if (unreachable.length > 0 || foundLegacy.length > 0) {
  console.error(JSON.stringify(report, null, 2));
  process.exit(1);
}

console.log(`Reachability OK: ${functions.size} top-level functions in frontend/app.js, 0 unreachable, 0 legacy symbols.`);
