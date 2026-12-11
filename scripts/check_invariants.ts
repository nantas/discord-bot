import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import MarkdownIt from "markdown-it";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const inventoryModule = "herdr_inventory.ts";
const testExtension = /\.test\.ts$/;
const inventoryCommand = /\bhc\s+['"]?ls['"]?\s+['"]?(?:--all['"]?\s+['"]?--json|--json['"]?\s+['"]?--all)(?![\w-])/;
const terminalGetCommand = /\bhc\s+['"]?get\b.*--json/;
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
  return /^(?:(?:run_?)?herdr(?:_?bin|-?core)?|hc(?:_?bin|exec)?)(?:\.exe)?$/i.test(command ?? "");
}

function unwrapExpression(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression;
  return node;
}

function herdrArgument(call: ts.CallExpression): ts.Expression | undefined {
  if (isHerdrCommand(call.expression)) return call.arguments[0];
  if (isHerdrCommand(call.arguments[0])) return call.arguments[1];
}

function sourceProgram(file: ts.SourceFile): ts.Program {
  const options = { allowJs: true, noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options, true);
  host.getSourceFile = name => name === file.fileName ? file : undefined;
  return ts.createProgram([file.fileName], options, host);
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
    checker ??= sourceProgram(file).getTypeChecker();
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration) && ts.isVariableDeclarationList(declaration.parent) &&
      (declaration.parent.flags & ts.NodeFlags.Const) && declaration.initializer) {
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
        if ((args.has("ls") && args.has("--all") && args.has("--json")) || args.has("get") && args.has("--json"))
          report(unwrapExpression(argument));
      }
    }
    // This wire field is interpreted only by the inventory decoder.
    const rawInventoryField = ts.isIdentifier(node) && node.text === "hidden_finished" ||
      ts.isStringLiteralLike(node) && node.text === "hidden_finished" &&
        (ts.isElementAccessExpression(node.parent) || ts.isPropertyAssignment(node.parent) || ts.isBindingElement(node.parent));
    if ((ts.isStringLiteralLike(node) && (inventoryCommand.test(node.text) || terminalGetCommand.test(node.text))) || rawInventoryField) report(node);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return [...offendingLines].map(line => `${path}:${line}: ${inventoryDiagnostic}`);
}

export function parseNodeTestFiles(script: unknown): Set<string> {
  const testCommand = typeof script === "string" && /^[ \t]*node[ \t]+--test(?:[ \t]+([^;&|<>\r\n]*))?$/.exec(script);
  let args = (testCommand && testCommand[1]) || "";
  const registered = new Set<string>();
  while ((args = args.trimStart()) && !args.startsWith("#")) {
    const word = /^(?:"([^"$`\\]*)"|'([^']*)'|([^ \t'"`$\\<>]+))(?=[ \t]|$)/.exec(args);
    if (!word) { registered.clear(); break; }
    const token = (word[1] ?? word[2] ?? word[3]).replace(/^\.\//, "");
    if (token.startsWith("-") || token.includes("<") || token.includes(">")) { registered.clear(); break; }
    registered.add(token);
    args = args.slice(word[0].length);
  }
  return registered;
}

export function checkTestRegistration(paths: readonly string[], packageJson: string): string[] {
  const scripts = (JSON.parse(packageJson).scripts ?? {}) as Record<string, unknown>;
  const active = parseNodeTestFiles(scripts.test);
  return paths.filter(path => testExtension.test(path) && !active.has(path))
    .map(path => `${path}: Register this file in package.json scripts.test.`);
}

const e2eCli = ".agents/skills/discord-bot-domain/scripts/e2e-verify.mjs";

function readInvariantFile(repoRoot: string, path: string, errors: string[]): string | undefined {
  try {
    return readFileSync(resolve(repoRoot, path), "utf8");
  } catch (error) {
    errors.push(`${path}: Cannot read invariant input (${(error as NodeJS.ErrnoException).code ?? "unknown error"}).`);
  }
}

type RuntimeModuleReference = { kind: "import" | "require"; argument: ts.Expression | undefined };

function runtimeModuleReference(node: ts.Node, staticOnly: boolean): RuntimeModuleReference | undefined {
  // Node 24 strips inline type specifiers but still loads the module through the empty declaration.
  // Use import type or export type to erase the whole declaration.
  if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) {
    return { kind: "import", argument: node.moduleSpecifier };
  }
  if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier) {
    return { kind: "import", argument: node.moduleSpecifier };
  }
  if (staticOnly || !ts.isCallExpression(node)) return;
  const callee = node.expression;
  if (callee.kind === ts.SyntaxKind.ImportKeyword) return { kind: "import", argument: node.arguments[0] };
  // createRequire takes a base filename. The function it returns loads the module.
  if ((ts.isIdentifier(callee) && callee.text === "require") ||
    (ts.isCallExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "createRequire")) {
    return { kind: "require", argument: node.arguments[0] };
  }
}

function resolveProductionImport(repoRoot: string, importer: string, specifier: string, kind: RuntimeModuleReference["kind"]): string | undefined {
  try {
    const insideRepo = (path: string) => {
      const fromRoot = relative(repoRoot, path);
      return !isAbsolute(fromRoot) && fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`);
    };
    const lexicalPath = kind === "require" ? resolve(dirname(importer), specifier) :
      fileURLToPath(new URL(specifier, pathToFileURL(importer)));
    if (!insideRepo(lexicalPath)) return;
    const target = kind === "require" ? createRequire(importer).resolve(specifier) : lexicalPath;
    if (!insideRepo(target)) return;
    const canonical = realpathSync(target);
    if (insideRepo(canonical) && statSync(canonical).isFile()) return canonical;
  } catch {
    // Report an unresolved import at its source location.
  }
}

export function checkProductionDependencyGraph(repoRoot: string): string[] {
  repoRoot = realpathSync(repoRoot);
  const readErrors: string[] = [];
  const manifest = readInvariantFile(repoRoot, "package.json", readErrors);
  if (manifest === undefined) return readErrors;
  const dependencies = new Set(Object.keys(JSON.parse(manifest).dependencies ?? {}));
  const errors = new Set<string>();

  function walk(entries: string[], staticOnly: boolean) {
    const pending = entries.map(path => resolve(repoRoot, path));
    const visited = new Set<string>();
    for (const path of pending) {
      if (visited.has(path)) continue;
      visited.add(path);
      const name = relative(repoRoot, path);
      const source = readInvariantFile(repoRoot, name, readErrors);
      if (source === undefined) continue;
      const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);

      function visit(node: ts.Node) {
        const reference = runtimeModuleReference(node, staticOnly);
        if (reference) checkReference(node, reference);
        ts.forEachChild(node, visit);
      }

      function checkReference(node: ts.Node, { kind, argument }: RuntimeModuleReference) {
        const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
        const location = `${name}:${line + 1}`;
        if (!argument || !ts.isStringLiteralLike(argument)) {
          errors.add(`${location}: Production dynamic import/require must use a static string literal specifier so the production dependency graph can be verified.`);
          return;
        }
        const specifier = argument.text;
        if (specifier.startsWith("./") || specifier.startsWith("../")) {
          const target = resolveProductionImport(repoRoot, path, specifier, kind);
          if (target) pending.push(target);
          else errors.add(`${location}: Cannot resolve relative production import ${JSON.stringify(specifier)} to a file inside the repository.`);
        } else if (!isBuiltin(specifier)) {
          const packageName = specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");
          if (staticOnly) {
            errors.add(`${location}: E2E CLI startup imports external package ${JSON.stringify(packageName)} via ${JSON.stringify(specifier)}. Use a built-in or local module, or defer the import until the command runs.`);
          } else if (!dependencies.has(packageName)) {
            errors.add(`${location}: Production module imports non-runtime package ${JSON.stringify(packageName)} via ${JSON.stringify(specifier)} (not in package.json dependencies). Remove the import or declare the package in dependencies.`);
          }
        }
      }
      visit(file);
    }
  }

  // Both production entry points: the Bot and the read-only operator CLI.
  walk(["discord_bot.ts", "cli.ts", e2eCli], false);
  // The CLI must load from an archive before command-specific imports can run.
  walk([e2eCli], true);
  return [...new Set(readErrors), ...errors];
}

function readInvariantSource(repoRoot: string, path: string, errors: string[]): ts.SourceFile | undefined {
  const source = readInvariantFile(repoRoot, path, errors);
  if (source === undefined) return;
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const diagnostics = sourceProgram(file).getSyntacticDiagnostics(file);
  if (!diagnostics.length) return file;
  for (const diagnostic of diagnostics) {
    const { line } = file.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
    errors.push(`${path}:${line + 1}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`);
  }
}

function variables(statements: readonly ts.Statement[]) {
  return statements.filter(ts.isVariableStatement).flatMap(statement => [...statement.declarationList.declarations]);
}

function objectProperties(expression: ts.Expression | undefined, bindings: Map<string, ts.Expression>, seen = new Set<string>()): Map<string, ts.Expression> | undefined {
  if (expression && ts.isIdentifier(expression) && !seen.has(expression.text)) {
    return objectProperties(bindings.get(expression.text), bindings, new Set([...seen, expression.text]));
  }
  if (!expression || !ts.isObjectLiteralExpression(expression)) return;
  const properties = new Map<string, ts.Expression>();
  for (const property of expression.properties) {
    if (ts.isSpreadAssignment(property)) {
      const spread = objectProperties(property.expression, bindings, seen);
      if (!spread) return;
      for (const [key, value] of spread) properties.set(key, value);
    } else if ((ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) &&
      (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))) {
      properties.set(property.name.text, ts.isPropertyAssignment(property) ? property.initializer : property.name);
    } else {
      return;
    }
  }
  return properties;
}

function findFunction(file: ts.SourceFile, name: string): ts.FunctionDeclaration | undefined {
  return file.statements.filter(ts.isFunctionDeclaration).find(node => node.name?.text === name && node.body);
}

function isNamed(expression: ts.Expression, name: string): boolean {
  const node = unwrapExpression(expression);
  return ts.isIdentifier(node) && node.text === name;
}

function binary(expression: ts.Expression, operator: ts.SyntaxKind): ts.BinaryExpression | undefined {
  const node = unwrapExpression(expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === operator) return node;
}

function hasRequiredRolloutGuard(statements: readonly ts.Statement[]): boolean {
  const target = statements.findIndex(statement => variables([statement]).some(node => node.name.getText() === "targetCommit"));
  if (target === -1) return false;
  return statements.slice(0, target).some(statement => {
    if (!ts.isExpressionStatement(statement)) return false;
    const call = unwrapExpression(statement.expression);
    if (!ts.isCallExpression(call) || call.questionDotToken || !isNamed(call.expression, "requireThat") || !call.arguments[0]) return false;
    const guard = binary(call.arguments[0], ts.SyntaxKind.BarBarToken);
    if (!guard || !isNamed(guard.left, "rollback")) return false;
    const checks = binary(guard.right, ts.SyntaxKind.AmpersandAmpersandToken);
    if (!checks) return false;
    const typeCheck = binary(checks.left, ts.SyntaxKind.EqualsEqualsEqualsToken);
    if (!typeCheck) return false;
    const testedType = unwrapExpression(typeCheck.left);
    const stringType = unwrapExpression(typeCheck.right);
    const testSha = unwrapExpression(checks.right);
    if (!ts.isTypeOfExpression(testedType) || !isNamed(testedType.expression, "expectedSha") ||
      !ts.isStringLiteral(stringType) || stringType.text !== "string" || !ts.isCallExpression(testSha)) return false;
    const method = unwrapExpression(testSha.expression);
    return ts.isPropertyAccessExpression(method) && !testSha.questionDotToken && !method.questionDotToken &&
      isNamed(method.expression, "shaPattern") && method.name.text === "test" &&
      testSha.arguments.length === 1 && isNamed(testSha.arguments[0], "expectedSha");
  });
}

function hasUnexpectedShaWrite(rollout: ts.FunctionDeclaration): boolean {
  function containsInput(node: ts.Node): boolean {
    return ts.isIdentifier(node) && (node.text === "expectedSha" || node.text === "expectedTargetSha") ||
      ts.forEachChild(node, containsInput) === true;
  }
  function writesInput(expression: ts.Expression): boolean {
    const node = unwrapExpression(expression);
    return (ts.isIdentifier(node) || ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node)) && containsInput(node);
  }
  const directExpressions = rollout.body?.statements.filter(ts.isExpressionStatement)
    .map(statement => unwrapExpression(statement.expression));
  function visit(node: ts.Node): boolean {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment && writesInput(node.left)) {
      if (!isNamed(node.left, "expectedSha") || !directExpressions?.includes(node)) return true;
      if (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken) return !isNamed(node.right, "expectedTargetSha");
      const fallback = binary(node.right, ts.SyntaxKind.QuestionQuestionToken);
      return node.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !fallback ||
        !isNamed(fallback.left, "expectedSha") || !isNamed(fallback.right, "expectedTargetSha");
    }
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
      (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken) && writesInput(node.operand)) return true;
    if ((ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
      !ts.isVariableDeclarationList(node.initializer) && writesInput(node.initializer)) return true;
    if (ts.isVariableDeclaration(node) && containsInput(node.name)) return true;
    return ts.forEachChild(node, visit) === true;
  }
  const options = rollout.parameters[0]?.name;
  // These values must come from their named options before the documented alias fallback runs.
  if (!options || !ts.isObjectBindingPattern(options) || ["expectedSha", "expectedTargetSha"].some(name =>
    !options.elements.some(element => !element.initializer && ts.isIdentifier(element.name) && element.name.text === name &&
      (!element.propertyName || element.propertyName.getText() === name)))) return true;
  return ts.forEachChild(rollout, visit) === true;
}

function abortsWhenLockHeld(statement: ts.Statement | undefined): boolean {
  if (!statement || !ts.isIfStatement(statement)) return false;
  const condition = unwrapExpression(statement.expression);
  const branch = statement.thenStatement;
  return ts.isPrefixUnaryExpression(condition) && condition.operator === ts.SyntaxKind.ExclamationToken &&
    isNamed(condition.operand, "unlock") && (ts.isThrowStatement(branch) ||
      ts.isBlock(branch) && branch.statements.length === 1 && ts.isThrowStatement(branch.statements[0]));
}

function checkHealthSnapshot(cli: ts.SourceFile): string[] {
  const errors: string[] = [];
  const imported = cli.statements.filter(ts.isImportDeclaration).some(node => {
    const clause = node.importClause;
    return ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === "../../../../health_contract.ts" &&
      clause && !clause.isTypeOnly && clause.namedBindings && ts.isNamedImports(clause.namedBindings) &&
      clause.namedBindings.elements.some(element => !element.isTypeOnly && !element.propertyName && element.name.text === "isValidHealthSnapshot");
  });
  const body = findFunction(cli, "health")?.body?.statements ?? [];
  const bindings = new Map(variables(body).flatMap(node =>
    ts.isIdentifier(node.name) && node.initializer ? [[node.name.text, unwrapExpression(node.initializer)]] : []));
  const snapshotOk = bindings.get("snapshotOk");
  if (!imported || !snapshotOk || !ts.isCallExpression(snapshotOk) || snapshotOk.questionDotToken ||
    !isNamed(snapshotOk.expression, "isValidHealthSnapshot") || snapshotOk.arguments.length !== 1 ||
    !isNamed(snapshotOk.arguments[0], "snapshot")) {
    errors.push(`${e2eCli}: health() must set snapshotOk using isValidHealthSnapshot from health_contract.ts.`);
  }
  const healthy = bindings.get("healthy");
  function requiresSnapshot(expression: ts.Expression): boolean {
    const conjunction = binary(expression, ts.SyntaxKind.AmpersandAmpersandToken);
    return conjunction ? requiresSnapshot(conjunction.left) || requiresSnapshot(conjunction.right) : isNamed(expression, "snapshotOk");
  }
  if (!healthy || !binary(healthy, ts.SyntaxKind.AmpersandAmpersandToken) || !requiresSnapshot(healthy)) {
    errors.push(`${e2eCli}: health() must include snapshotOk as a required condition in the healthy conjunction.`);
  }
  const followed = new Set<string>();
  function usesPriorExit(node: ts.Node): boolean {
    if (ts.isIdentifier(node)) {
      if (node.text === "lastExitCode") return true;
      const value = bindings.get(node.text);
      if (value && !followed.has(node.text)) {
        followed.add(node.text);
        if (usesPriorExit(value)) return true;
      }
    }
    return ts.forEachChild(node, usesPriorExit) === true;
  }
  if (healthy && usesPriorExit(healthy)) {
    errors.push(`${e2eCli}: health() must not gate healthy on launchctl lastExitCode from the previous run.`);
  }
  return errors;
}

export function checkE2eVerifyGates(repoRoot: string): string[] {
  const errors: string[] = [];
  const cli = readInvariantSource(repoRoot, e2eCli, errors);
  if (cli) {
    errors.push(...checkHealthSnapshot(cli));
    const bindings = new Map(variables(cli.statements).flatMap(node =>
      ts.isIdentifier(node.name) && node.initializer ? [[node.name.text, node.initializer]] : []));
    const commands = objectProperties(bindings.get("commands"), bindings);
    const flags = objectProperties(bindings.get("flags"), bindings);
    for (const [command, handler] of [
      ["live-review", "liveReview"], ["live-consult", "liveConsult"],
      ["live-exec", "liveExec"], ["live-issue-create", "liveIssueCreate"],
    ]) {
      if (commands?.get(command)?.getText() !== handler) errors.push(`${e2eCli}: Missing ${command} registration for ${handler}.`);
      const commandFlags = objectProperties(flags?.get(command), bindings);
      for (const flag of ["target-repo", "target-ref", "model"]) {
        const value = commandFlags?.get(flag);
        if (!value || !ts.isStringLiteral(value) || value.text !== "value") {
          errors.push(`${e2eCli}: ${command} must accept --${flag} as a value flag.`);
        }
      }
    }
    for (const name of ["audit", "observe"]) {
      const stateDir = objectProperties(flags?.get(name), bindings)?.get("state-dir");
      if (commands?.get(name)?.getText() !== name || !stateDir || !ts.isStringLiteral(stateDir) || stateDir.text !== "value") {
        errors.push(`${e2eCli}: ${name} must accept --state-dir as a value flag.`);
      }
    }
    const expectedSha = objectProperties(flags?.get("rollout"), bindings)?.get("expected-sha");
    const shaPattern = bindings.get("shaPattern");
    const rollout = findFunction(cli, "rollout");
    if (commands?.get("rollout")?.getText() !== "rollout" || !expectedSha || !ts.isStringLiteral(expectedSha) ||
      expectedSha.text !== "value" || shaPattern?.getText() !== "/^[0-9a-f]{40}$/" ||
      !hasRequiredRolloutGuard(rollout?.body?.statements ?? [])) {
      errors.push(`${e2eCli}: rollout must require a 40-hex --expected-sha before resolving any non-rollback target.`);
    }
    if (rollout && hasUnexpectedShaWrite(rollout)) {
      errors.push(`${e2eCli}: rollout may only fill an absent expectedSha from the expectedTargetSha option.`);
    }
  }
  return errors;
}

export function checkAgentDocLinks(repoRoot: string): string[] {
  const skills = ".agents/skills";
  const skillPaths = existsSync(resolve(repoRoot, ".git")) ?
    execFileSync("git", ["ls-files", "--cached", "-z", "--", skills], { cwd: repoRoot, encoding: "utf8" }).split("\0") :
    // Source archives omit Git metadata. Every skill file in the archive is tracked at the archived ref.
    existsSync(resolve(repoRoot, skills)) ? readdirSync(resolve(repoRoot, skills), { recursive: true, encoding: "utf8" }).map(path => join(skills, path)) : [];
  const parser = new MarkdownIt();
  const parseLink = parser.inline.ruler.getRules("").find(rule => rule.name === "link");
  if (!parseLink) throw new Error("Markdown link rule is unavailable for the agent document link check.");
  // Inline tokens have no source map of their own. Preserve the link's offset within the mapped block.
  parser.inline.ruler.at("link", (state, silent) => {
    const position = state.pos;
    const firstToken = state.tokens.length;
    if (!parseLink(state, silent)) return false;
    if (!silent) {
      const link = state.tokens.slice(firstToken).find(token => token.type === "link_open");
      if (link) link.meta = { lineOffset: state.src.slice(0, position).split("\n").length - 1 };
    }
    return true;
  });
  const errors: string[] = [];
  for (const path of ["AGENTS.md", ...new Set(skillPaths.filter(path => path.endsWith(".md")))].sort()) {
    const file = resolve(repoRoot, path);
    if (!existsSync(file)) continue;
    let blockLine = 0;
    for (const token of parser.parse(readFileSync(file, "utf8"), {})) {
      if (token.map) blockLine = token.map[0];
      for (const child of token.children ?? []) {
        if (child.type !== "link_open" || typeof child.meta?.lineOffset !== "number") continue;
        const target = child.attrGet("href");
        if (typeof target !== "string" || /^(?:[a-z][a-z\d+.-]*:|\/)/i.test(target)) continue;
        const pathname = target.split(/[?#]/, 1)[0];
        if (!pathname || isAbsolute(pathname)) continue;
        const line = blockLine + child.meta.lineOffset + 1;
        let decodedPath: string;
        try { decodedPath = decodeURIComponent(pathname); }
        catch { decodedPath = pathname; }
        if (!existsSync(resolve(dirname(file), decodedPath))) errors.push(`${path}:${line}: Broken relative link -> ${target}`);
      }
    }
  }
  return errors;
}

export function checkRepository(): string[] {
  const paths = [...new Set(execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: root, encoding: "utf8",
  }).split("\0").filter(path => path && existsSync(resolve(root, path))))].sort();
  return [...paths.filter(path => path !== inventoryModule && !testExtension.test(path) && /\.(?:ts|mjs)$/.test(path))
    .flatMap(path => checkHerdrInventorySource(path, readFileSync(resolve(root, path), "utf8"))),
  ...checkTestRegistration(paths, readFileSync(resolve(root, "package.json"), "utf8")),
  ...checkProductionDependencyGraph(root),
  ...checkE2eVerifyGates(root),
  ...checkAgentDocLinks(root)];
}

if (import.meta.main) {
  const errors = checkRepository();
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
  else console.log("Herdr inventory, test registration, production dependencies, E2E gates, and agent document links passed.");
}
