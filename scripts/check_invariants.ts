import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const inventoryModule = "herdr_inventory.ts";
const testExtension = /\.test\.ts$/;
const inventoryCommand = /\bhc\s+['"]?ls['"]?\s+['"]?(?:--all['"]?\s+['"]?--json|--json['"]?\s+['"]?--all)(?![\w-])/;
const inventoryDiagnostic = "Use listLocalHerdrInventory or parseLocalHerdrInventory from herdr_inventory.ts for Herdr inventory.";

function hasApprovedException(line: string, today: string) {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, line);
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (token !== ts.SyntaxKind.SingleLineCommentTrivia) continue;
    const match = /^\/\/ correct-exception: ([^|]+) \| expires: (\d{4}-\d{2}-\d{2}) \| approved: (\S[^|]*)$/.exec(scanner.getTokenText().trimEnd());
    if (!match?.[1].trim()) return false;
    const expiry = new Date(`${match[2]}T00:00:00Z`);
    return Number.isFinite(+expiry) && expiry.toISOString().slice(0, 10) === match[2] && match[2] >= today;
  }
  return false;
}

function isHerdrCommand(node: ts.Expression | undefined): boolean {
  if (node && ts.isPropertyAccessExpression(node)) node = node.name;
  if (!node || !(ts.isIdentifier(node) || ts.isStringLiteralLike(node))) return false;
  const command = node.text.split(/[\\/]/).at(-1);
  return /^(?:hc(?:_?bin|exec)?|herdr(?:_?bin|-?core)?)(?:\.exe)?$/i.test(command ?? "");
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}

function herdrArgument(call: ts.CallExpression): ts.Expression | undefined {
  if (isHerdrCommand(call.expression)) return call.arguments[0];
  if (isHerdrCommand(call.arguments[0])) return call.arguments[1];
}

function sourceTypeChecker(file: ts.SourceFile): ts.TypeChecker {
  const options = { allowJs: true, noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options, true);
  host.getSourceFile = name => name === file.fileName ? file : undefined;
  return ts.createProgram([file.fileName], options, host).getTypeChecker();
}

export function checkHerdrInventorySource(path: string, source: string, today = new Date().toISOString().slice(0, 10)): string[] {
  if (path === inventoryModule || testExtension.test(path) || !/\.(?:ts|mjs)$/.test(path)) return [];
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const lines = source.split(/\r?\n/);
  const offendingLines = new Set<number>();
  let checker: ts.TypeChecker | undefined;
  function localValue(expression: ts.Expression): ts.Expression {
    const node = unwrapExpression(expression);
    if (!ts.isIdentifier(node)) return node;
    checker ??= sourceTypeChecker(file);
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent) &&
      (declaration.parent.flags & ts.NodeFlags.BlockScoped) && declaration.initializer) {
      return unwrapExpression(declaration.initializer);
    }
    return node;
  }
  function report(node: ts.Node) {
    const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
    if (!hasApprovedException(lines[line], today)) offendingLines.add(line + 1);
  }
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const argument = herdrArgument(node);
      const value = argument && localValue(argument);
      if (value && ts.isArrayLiteralExpression(value)) {
        const args = new Set(value.elements.map(localValue).filter(ts.isStringLiteralLike).map(element => element.text));
        if (args.has("ls") && args.has("--all") && args.has("--json")) report(unwrapExpression(argument));
      }
    }
    // This wire field is interpreted only by the inventory decoder.
    const rawInventoryField = ts.isIdentifier(node) && node.text === "hidden_finished" ||
      ts.isStringLiteralLike(node) && node.text === "hidden_finished" &&
        (ts.isElementAccessExpression(node.parent) || ts.isPropertyAssignment(node.parent) || ts.isBindingElement(node.parent));
    if ((ts.isStringLiteralLike(node) && inventoryCommand.test(node.text)) || rawInventoryField) report(node);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return [...offendingLines].map(line => `${path}:${line}: ${inventoryDiagnostic}`);
}

export function checkTestRegistration(paths: readonly string[], packageJson: string): string[] {
  const script: unknown = JSON.parse(packageJson).scripts?.test;
  const testCommand = typeof script === "string" && /^[ \t]*node[ \t]+--test(?:[ \t]+([^;&|\r\n]*))?$/.exec(script);
  let args = (testCommand && testCommand[1]) || "";
  const registered = new Set<string>();
  while ((args = args.trimStart()) && !args.startsWith("#")) {
    const word = /^(?:"([^"$`\\]*)"|'([^']*)'|([^ \t'"`$\\]+))(?=[ \t]|$)/.exec(args);
    if (!word) { registered.clear(); break; }
    registered.add((word[1] ?? word[2] ?? word[3]).replace(/^\.\//, ""));
    args = args.slice(word[0].length);
  }
  return paths.filter(path => testExtension.test(path) && !registered.has(path))
    .map(path => `${path}: Register this file in package.json scripts.test.`);
}

export function checkRepository(): string[] {
  const paths = [...new Set(execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: root, encoding: "utf8",
  }).split("\0").filter(path => path && existsSync(resolve(root, path))))].sort();
  return [...paths.filter(path => path !== inventoryModule && !testExtension.test(path) && /\.(?:ts|mjs)$/.test(path))
    .flatMap(path => checkHerdrInventorySource(path, readFileSync(resolve(root, path), "utf8"))),
  ...checkTestRegistration(paths, readFileSync(resolve(root, "package.json"), "utf8"))];
}

if (import.meta.main) {
  const errors = checkRepository();
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
  else console.log("Herdr inventory and test registration checks passed.");
}
