import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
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

const webSkill = ".agents/skills/verify-web-console";
const e2eCli = ".agents/skills/discord-bot-domain/scripts/e2e-verify.mjs";
const liveRunner = "live_review_e2e.ts";
const featureDocs = {
  overview: "overview-timeline",
  inbox: "inbox-deliveries",
  transactions: "transactions-scene",
  buckets: "hourly-buckets",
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
import json
import sys

source = ast.parse(sys.stdin.read())

def function(name):
    matches = [node for node in source.body if isinstance(node, ast.FunctionDef) and node.name == name]
    if len(matches) != 1:
        sys.exit(f'expected exactly one {name} function')
    return matches[0]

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
assignments = [node.value for node in source.body if isinstance(node, ast.Assign)
               and any(isinstance(target, ast.Name) and target.id == 'FINGERPRINT_SOURCES'
                       for target in node.targets)]
if len(assignments) != 1 or not isinstance(assignments[0], (ast.Tuple, ast.List)) or not all(
        isinstance(node, ast.Constant) and isinstance(node.value, str) for node in assignments[0].elts):
    sys.exit('expected one literal FINGERPRINT_SOURCES list or tuple')
fingerprint = [node.value for node in assignments[0].elts] + ['scripts/serve-fixture.mjs', 'web/*.ts']
print(json.dumps(dict(features={name: checkpoints(name) for name in sys.argv[1:]}, fingerprint=fingerprint)))
`;

function readInvariantFile(repoRoot: string, path: string, errors: string[]): string | undefined {
  try {
    return readFileSync(resolve(repoRoot, path), "utf8");
  } catch (error) {
    errors.push(`${path}: Cannot read invariant input (${(error as NodeJS.ErrnoException).code ?? "unknown error"}).`);
  }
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
    return [`${driverPath}: Cannot parse checkpoint and fingerprint invariants: ${result.error?.message ?? result.stderr.trim()}.`];
  }
  const { features, fingerprint } = JSON.parse(result.stdout) as {
    features: Record<string, string[]>;
    fingerprint: string[];
  };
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

function functionBody(file: ts.SourceFile, name: string): readonly ts.Statement[] {
  return file.statements.filter(ts.isFunctionDeclaration).find(node => node.name?.text === name && node.body)?.body?.statements ?? [];
}

function hasRequiredRolloutGuard(statements: readonly ts.Statement[]): boolean {
  const target = statements.findIndex(statement => variables([statement]).some(node => node.name.getText() === "targetCommit"));
  if (target === -1) return false;
  return statements.slice(0, target).some(statement => {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
    const { expression, arguments: [condition] } = statement.expression;
    return expression.getText() === "requireThat" &&
      condition?.getText().replace(/\s/g, "").replaceAll('"', "'") ===
        "rollback||typeofexpectedSha==='string'&&shaPattern.test(expectedSha)";
  });
}

export function checkE2eVerifyGates(repoRoot: string): string[] {
  const errors: string[] = [];
  const cli = readInvariantSource(repoRoot, e2eCli, errors);
  if (cli) {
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
    if (commands?.get("rollout")?.getText() !== "rollout" || !expectedSha || !ts.isStringLiteral(expectedSha) ||
      expectedSha.text !== "value" || shaPattern?.getText() !== "/^[0-9a-f]{40}$/" ||
      !hasRequiredRolloutGuard(functionBody(cli, "rollout"))) {
      errors.push(`${e2eCli}: rollout must require a 40-hex --expected-sha before resolving any non-rollback target.`);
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
    const body = functionBody(runner, "runLiveScenario");
    const acquire = body.findIndex(statement => variables([statement]).some(node => {
      if (node.name.getText() !== "unlock" || !node.initializer || !ts.isCallExpression(node.initializer)) return false;
      const { expression, arguments: [path, pid] } = node.initializer;
      return expression.getText() === "acquirePidLock" && pid?.getText() === "process.pid" &&
        path?.getText().replace(/\s/g, "").replaceAll('"', "'") === "lockPath??join(parent,'.e2e-live.lock')";
    }));
    const held = body[acquire + 1];
    if (!imported || acquire === -1 || !held || !ts.isIfStatement(held) || held.expression.getText() !== "!unlock" ||
      !ts.isThrowStatement(held.thenStatement)) {
      errors.push(`${liveRunner}: runLiveScenario must import and call acquirePidLock from ./pid_lock.ts on the shared .e2e-live.lock and abort when the lock is held.`);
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
  ...checkVerifyWebConsoleParity(root),
  ...checkE2eVerifyGates(root)];
}

if (import.meta.main) {
  const errors = checkRepository();
  for (const error of errors) console.error(error);
  if (errors.length) process.exitCode = 1;
  else console.log("Herdr inventory, test registration, Web Console parity, and E2E gate checks passed.");
}
