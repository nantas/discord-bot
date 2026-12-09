import { execFileSync, spawnSync } from "node:child_process";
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
  const legacy = parseNodeTestFiles(scripts["test:legacy-deploy"]);
  return paths.filter(path => testExtension.test(path)).flatMap(path => {
    if (path.startsWith("deploy/")) {
      return active.has(path) || legacy.has(path) ? [] :
        [`${path}: Register this file in package.json scripts.test or scripts["test:legacy-deploy"].`];
    }
    return active.has(path) ? [] : [`${path}: Register this file in package.json scripts.test.`];
  });
}

const webSkill = ".agents/skills/verify-web-console";
const e2eCli = ".agents/skills/discord-bot-domain/scripts/e2e-verify.mjs";
const liveRunner = "live_review_e2e.ts";
const featureDocs = {
  overview: "overview-timeline",
  inbox: "inbox-deliveries",
  transactions: "transactions-scene",
  works_and_effects: "works-and-effects",
  raw_json: "raw-json-and-layout",
};
const requiredFingerprint = [
  "discord_bot.ts", "native_config.ts", "event_store.ts", "durable_store.ts", "event_router.ts",
  "scripts/serve-fixture.mjs", "web/*.ts",
];
const markdown = new MarkdownIt();

// Parse the Python driver without importing it or its browser dependencies.
const inspectWebDriver = String.raw`
import ast
from itertools import zip_longest
import json
import sys

source = ast.parse(sys.stdin.read())

def function(name):
    matches = [node for node in source.body if isinstance(node, ast.FunctionDef) and node.name == name]
    if len(matches) != 1:
        sys.exit(f'expected exactly one {name} function')
    return matches[0]

def named(node, name):
    return isinstance(node, ast.Name) and node.id == name

def assignment(body, name):
    matches = [node.value for node in body if isinstance(node, ast.Assign)
               and any(named(target, name) for target in node.targets)]
    if len(matches) != 1:
        sys.exit(f'expected exactly one assignment to {name}')
    return matches[0]

def literal_strings(node, name):
    if not isinstance(node, (ast.Tuple, ast.List)) or not all(
            isinstance(item, ast.Constant) and isinstance(item.value, str) for item in node.elts):
        sys.exit(f'expected a literal {name} list or tuple')
    return [item.value for item in node.elts]

def drive_handlers(feature_ids):
    selected = assignment(function('drive').body, 'selected')
    if isinstance(selected, ast.Dict):
        keys = literal_strings(ast.List(elts=selected.keys), 'drive feature IDs')
        handlers = selected.values
    else:
        if not (isinstance(selected, ast.Call) and named(selected.func, 'dict')
                and len(selected.args) == 1 and not selected.keywords):
            sys.exit('expected a drive handler mapping or dict(zip(FEATURES, (...)))')
        pairs = selected.args[0]
        if not (isinstance(pairs, ast.Call) and named(pairs.func, 'zip')
                and len(pairs.args) == 2 and not pairs.keywords and named(pairs.args[0], 'FEATURES')
                and isinstance(pairs.args[1], (ast.Tuple, ast.List))):
            sys.exit('expected drive to zip FEATURES to a literal handler list or tuple')
        keys, handlers = feature_ids, pairs.args[1].elts
    if not all(isinstance(handler, ast.Name) for handler in handlers):
        sys.exit('drive handler registration must use named handlers')
    # Unlike zip(), keep unmatched entries so the parity check can report a dropped or extra handler.
    return list(zip_longest(keys, (handler.id for handler in handlers)))

def checkpoints(name):
    calls = sorted((node for node in ast.walk(function(name)) if isinstance(node, ast.Call)
                    and isinstance(node.func, ast.Attribute) and node.func.attr == 'capture'
                    and isinstance(node.func.value, ast.Name) and node.func.value.id == 'journey'),
                   key=lambda node: (node.lineno, node.col_offset))
    values = []
    for call in calls:
        if not call.args or not isinstance(call.args[0], ast.Constant) or not isinstance(call.args[0].value, str):
            sys.exit(f'{name}: expected a literal checkpoint name at line {call.lineno}')
        values.append(call.args[0].value)
    return values

# Match the composition of fingerprint_paths. Read the literal source list separately so
# new fingerprint entries have to be documented and unsupported expressions fail closed.
expected = ast.parse('''
paths = [REPO / name for name in FINGERPRINT_SOURCES]
paths.append(SCRIPTS / 'serve-fixture.mjs')
paths.extend((REPO / 'web').glob('*.ts'))
return sorted(paths)
''')
if ast.dump(ast.Module(body=function('fingerprint_paths').body, type_ignores=[])) != ast.dump(expected):
    sys.exit('fingerprint_paths has an unsupported shape; update the static Doctor parity check')
fingerprint = literal_strings(assignment(source.body, 'FINGERPRINT_SOURCES'), 'FINGERPRINT_SOURCES')
fingerprint += ['scripts/serve-fixture.mjs', 'web/*.ts']
feature_ids = literal_strings(assignment(source.body, 'FEATURES'), 'FEATURES')
print(json.dumps(dict(features={name: checkpoints(name) for name in sys.argv[1:]}, fingerprint=fingerprint,
                      featureIds=feature_ids, registration=drive_handlers(feature_ids))))
`;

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

  walk(["discord_bot.ts", "web/server.ts", e2eCli], false);
  // The CLI must load from an archive before command-specific imports can run.
  walk([e2eCli], true);
  return [...new Set(readErrors), ...errors];
}

function markdownSection(source: string, heading: string) {
  const tokens = markdown.parse(source, {});
  const starts = tokens.flatMap((token, index) =>
    token.type === "heading_open" && token.level === 0 && tokens[index + 1]?.content === heading ? [index] : []);
  if (starts.length !== 1) return undefined;
  const start = starts[0];
  const end = tokens.findIndex((token, index) => index > start && token.type === "heading_open" &&
    token.level === 0 && Number(token.tag.slice(1)) <= Number(tokens[start].tag.slice(1)));
  return tokens.slice(start + 3, end === -1 ? undefined : end);
}

export function checkVerifyWebConsoleParity(repoRoot: string): string[] {
  const errors: string[] = [];
  const driverPath = `${webSkill}/scripts/verify-web-console`;
  const source = readInvariantFile(repoRoot, driverPath, errors);
  if (source === undefined) return errors;
  const result = spawnSync("python3", ["-I", "-c", inspectWebDriver, ...Object.keys(featureDocs)], {
    input: source, encoding: "utf8", timeout: 5000,
  });
  if (result.status !== 0) {
    return [`${driverPath}: Cannot parse checkpoint, feature registration, and fingerprint invariants: ${result.error?.message ?? result.stderr.trim()}.`];
  }
  const { features, fingerprint, featureIds, registration } = JSON.parse(result.stdout) as {
    features: Record<string, string[]>;
    fingerprint: string[];
    featureIds: string[];
    registration: [string | null, string | null][];
  };
  const expectedIds = Object.values(featureDocs);
  if (JSON.stringify(featureIds) !== JSON.stringify(expectedIds)) {
    errors.push(`${driverPath}: FEATURES must register ${JSON.stringify(expectedIds)} in order. Found ${JSON.stringify(featureIds)}.`);
  }
  const expectedRegistration = Object.entries(featureDocs).map(([handler, id]) => [id, handler]);
  if (JSON.stringify(registration) !== JSON.stringify(expectedRegistration)) {
    errors.push(`${driverPath}: drive handler registration must match ${JSON.stringify(expectedRegistration)} in order. ` +
      `Found ${JSON.stringify(registration)}.`);
  }
  for (const [feature, doc] of Object.entries(featureDocs)) {
    const path = `${webSkill}/features/${doc}.md`;
    const content = readInvariantFile(repoRoot, path, errors);
    if (content === undefined) continue;
    const section = markdownSection(content, "Sub-features");
    if (!section) {
      errors.push(`${path}: Expected exactly one Sub-features section.`);
      continue;
    }
    const documented = section.flatMap((token, index) => {
      if (token.type !== "list_item_open" || token.level !== 1) return [];
      const name = section[index + 2]?.children?.[0];
      return [name?.type === "code_inline" ? name.content : "<unnamed checkpoint>"];
    });
    const actual = features[feature];
    if (!actual.length || new Set(actual).size !== actual.length || documented.length !== actual.length ||
      actual.some((name, index) => name !== documented[index])) {
      errors.push(`${path}: Sub-features checkpoints must match ${feature} in order and without duplicates. ` +
        `Driver: ${JSON.stringify(actual)}. Markdown: ${JSON.stringify(documented)}.`);
    }
  }

  for (const entry of requiredFingerprint) {
    if (!fingerprint.includes(entry)) errors.push(`${driverPath}: fingerprint_paths is missing ${entry}.`);
  }
  const skillPath = `${webSkill}/SKILL.md`;
  const skill = readInvariantFile(repoRoot, skillPath, errors);
  if (skill === undefined) return errors;
  const doctor = markdownSection(skill, "Doctor");
  if (!doctor) return [...errors, `${skillPath}: Expected exactly one Doctor section.`];
  const documented = new Set(doctor.flatMap(token => (token.children ?? [])
    .filter(child => child.type === "code_inline" &&
      (fingerprint.includes(child.content) || /^[\w./*-]+\.(?:ts|mjs)$/.test(child.content)))
    .map(child => child.content)));
  for (const entry of new Set(fingerprint)) {
    if (!documented.has(entry)) errors.push(`${skillPath}: Doctor is missing fingerprint entry ${entry}.`);
  }
  for (const entry of documented) {
    if (!fingerprint.includes(entry)) errors.push(`${skillPath}: Doctor lists an unknown fingerprint entry ${entry}.`);
  }
  return errors;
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
    return ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === "../../../../web/snapshot_contract.ts" &&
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
    errors.push(`${e2eCli}: health() must set snapshotOk using isValidHealthSnapshot from web/snapshot_contract.ts.`);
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
  function checksLegacyBuckets(node: ts.Node): boolean {
    return (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === "dialogueBuckets" ||
      ts.forEachChild(node, checksLegacyBuckets) === true;
  }
  if (body.some(statement => !ts.isReturnStatement(statement) && checksLegacyBuckets(statement))) {
    errors.push(`${e2eCli}: health() must validate legacy dialogueBuckets through isValidHealthSnapshot from web/snapshot_contract.ts.`);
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

  const runner = readInvariantSource(repoRoot, liveRunner, errors);
  if (runner) {
    const imported = runner.statements.filter(ts.isImportDeclaration).some(node => {
      const clause = node.importClause;
      return ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text === "./pid_lock.ts" &&
        clause && !clause.isTypeOnly && clause.namedBindings && ts.isNamedImports(clause.namedBindings) &&
        clause.namedBindings.elements.some(element => !element.isTypeOnly && !element.propertyName && element.name.text === "acquirePidLock");
    });
    const body = findFunction(runner, "runLiveScenario")?.body?.statements ?? [];
    const acquire = body.findIndex(statement => variables([statement]).some(node => {
      if (node.name.getText() !== "unlock" || !node.initializer || !ts.isCallExpression(node.initializer)) return false;
      const { expression, arguments: [path, pid] } = node.initializer;
      return expression.getText() === "acquirePidLock" && pid?.getText() === "process.pid" &&
        path?.getText().replace(/\s/g, "").replaceAll('"', "'") === "lockPath??join(parent,'.e2e-live.lock')";
    }));
    if (!imported || acquire === -1 || !abortsWhenLockHeld(body[acquire + 1])) {
      errors.push(`${liveRunner}: runLiveScenario must import and call acquirePidLock from ./pid_lock.ts on the shared .e2e-live.lock and abort when the lock is held.`);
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
  ...checkVerifyWebConsoleParity(root),
  ...checkE2eVerifyGates(root),
  ...checkAgentDocLinks(root)];
}

if (import.meta.main) {
  const errors = checkRepository();
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
  else console.log("Herdr inventory, test registration, production dependencies, Web Console parity, E2E gates, and agent document links passed.");
}
