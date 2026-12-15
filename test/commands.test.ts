import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyCommand } from 'pi-helper-core';
import {
  dryRunFlags,
  goBuildCommand,
  goListModulesCommand,
  goListPackagesCommand,
  goModTidyDiffCommand,
  goTestCommand,
  goVetCommand,
} from '../src/go/commands.ts';
import { GO_RISK_RULES, GO_SAFE_OVERRIDES } from '../src/go/risk.ts';

const ctx = { cwd: '/work', projectRoot: '/work' };

test('go test covers the whole module by default with structured, uncached output', () => {
  const command = goTestCommand({}, ctx);
  assert.deepEqual(command.args, ['test', '-json', '-count=1', './...']);
  assert.equal(command.executable, 'go');
  assert.equal(command.cwd, '/work');
  assert.equal(command.risk, 'read');
});

test('targets replace the default pattern instead of adding to it', () => {
  const command = goTestCommand({ targets: ['./pkg/util', './pkg/calc'] }, ctx);
  assert.deepEqual(command.args, ['test', '-json', '-count=1', './pkg/util', './pkg/calc']);
  assert.equal(command.args.includes('./...'), false);
});

test('extra test arguments stay in argv order before targets', () => {
  const command = goTestCommand({ targets: ['./pkg/util'], extraArgs: ['-run', 'TestAdd'] }, ctx);
  assert.deepEqual(command.args, ['test', '-json', '-count=1', '-run', 'TestAdd', './pkg/util']);
});

test('build and vet use the default package pattern and classify by risk', () => {
  const build = goBuildCommand({}, ctx);
  assert.deepEqual(build.args, ['build', './...']);
  assert.equal(build.risk, 'mutating');
  const targeted = goBuildCommand({ targets: ['./cmd/app'], extraArgs: ['-trimpath'] }, ctx);
  assert.deepEqual(targeted.args, ['build', '-trimpath', './cmd/app']);

  const vet = goVetCommand({}, ctx);
  assert.deepEqual(vet.args, ['vet', './...']);
  assert.equal(vet.risk, 'read');
  assert.deepEqual(goVetCommand({ targets: ['./pkg/...'] }, ctx).args, ['vet', './pkg/...']);
});

test('the read-only conformance check is classified read', () => {
  const command = goModTidyDiffCommand(ctx);
  assert.deepEqual(command.args, ['mod', 'tidy', '-diff']);
  assert.equal(command.risk, 'read');
});

test('model listing commands are classified read', () => {
  assert.deepEqual(goListModulesCommand(ctx, true).args, ['list', '-m', '-json', 'all']);
  assert.deepEqual(goListModulesCommand(ctx, false).args, ['list', '-m', '-json']);
  assert.deepEqual(goListPackagesCommand(ctx).args, ['list', '-json', './...']);
  assert.equal(goListModulesCommand(ctx, true).risk, 'read');
  assert.equal(goListPackagesCommand(ctx).risk, 'read');
});

test('Go risk rules classify read and mutating commands', () => {
  const rules = { patterns: GO_RISK_RULES, safeOverrides: GO_SAFE_OVERRIDES };
  assert.equal(classifyCommand('go test -json ./...', rules).risk, 'read');
  assert.equal(classifyCommand('go vet ./...', rules).risk, 'read');
  assert.equal(classifyCommand('go list -json ./...', rules).risk, 'read');
  assert.equal(classifyCommand('go env -json', rules).risk, 'read');
  assert.equal(classifyCommand('go version', rules).risk, 'read');

  assert.equal(classifyCommand('go build ./...', rules).risk, 'mutating');
  assert.equal(classifyCommand('go mod tidy', rules).risk, 'mutating');
  assert.equal(classifyCommand('go get example.com/x', rules).risk, 'mutating');
  assert.equal(classifyCommand('go install example.com/x@latest', rules).risk, 'mutating');
  assert.equal(classifyCommand('go generate ./...', rules).risk, 'mutating');
  assert.equal(classifyCommand('go mod tidy -diff', rules).risk, 'read');
});

test('a compound command inherits the highest segment risk', () => {
  const rules = { patterns: GO_RISK_RULES, safeOverrides: GO_SAFE_OVERRIDES };
  assert.equal(classifyCommand('go test ./... && go mod tidy', rules).risk, 'mutating');
  assert.equal(classifyCommand('go test ./... && git push --force', rules).risk, 'irreversible');
});

test('dry-run flags are detected in built command arguments', () => {
  assert.deepEqual(dryRunFlags(['build', '-n', './...']), ['-n']);
  assert.deepEqual(dryRunFlags(['vet', '--n=true', './...']), ['--n=true']);
  assert.deepEqual(dryRunFlags(['build', '-trimpath', './...']), []);
});
