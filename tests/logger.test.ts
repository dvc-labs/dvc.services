import assert from 'node:assert/strict';
import test from 'node:test';
import { AuditLog, auditLevel, type AuditEvent } from '../src/audit.js';
import { captureLogger } from './helpers.js';

test('each line is one JSON object whose timestamp, level and event cannot be replaced by fields', () => {
  const { logger, raw, lines } = captureLogger('info');
  logger.write('warn', 'real_event', { event: 'forged', level: 'debug', timestamp: 'then', detail: 'kept' });
  assert.equal(raw.length, 1);
  assert.ok(!raw[0]!.includes('\n'));
  assert.equal(lines[0]!.event, 'real_event');
  assert.equal(lines[0]!.level, 'warn');
  assert.match(String(lines[0]!.timestamp), /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(lines[0]!.field_event, 'forged');
  assert.equal(lines[0]!.field_level, 'debug');
  assert.equal(lines[0]!.detail, 'kept');
});

test('secrets too short to redact safely are ignored rather than corrupting every line', () => {
  const { logger, raw, lines } = captureLogger('info', ['true', 'a', 'ACT', '12345678901']);
  logger.write('info', 'example', { ok: true, detail: 'a REDACTED value' });
  assert.equal(lines[0]!.ok, true);
  assert.equal(lines[0]!.event, 'example');
  assert.ok(!raw[0]!.includes('[REDACTED]'));
});

test('lines below the configured level are dropped and each level reaches the sink as itself', () => {
  const { logger, lines } = captureLogger('warn');
  for (const level of ['debug', 'info', 'warn', 'error'] as const) logger.write(level, `at_${level}`);
  assert.deepEqual(lines.map(line => line.event), ['at_warn', 'at_error']);
  assert.equal(logger.enabled('info'), false);
  assert.equal(logger.enabled('error'), true);
});

test('every configured secret is redacted, including JSON-escaped and overlapping values', () => {
  const token = 'discord-token-value';
  const hallKey = 'hall"key\\value';
  const { logger, raw } = captureLogger('info', [token, hallKey, '', `${token}-longer`]);
  logger.write('info', 'example', { detail: `${token} ${hallKey} Bearer ${hallKey} ${token}-longer` });
  assert.ok(!raw[0]!.includes('discord-token-value'));
  assert.ok(!raw[0]!.includes('key\\\\value'));
  assert.ok(!raw[0]!.includes('-longer'));
  assert.equal(raw[0]!.match(/\[REDACTED\]/g)?.length, 4);
});

test('audit records log critical failures at error or warn, so LOG_LEVEL=warn keeps them', () => {
  const base: AuditEvent = { event: 'cherry_role_failed', title: 'Role failed', outcome: 'role_hierarchy', priority: 'critical' };
  assert.equal(auditLevel(base), 'warn');
  assert.equal(auditLevel({ ...base, outcome: 'error' }), 'error');
  assert.equal(auditLevel({ ...base, priority: 'routine', outcome: 'awarded' }), 'info');
  assert.equal(auditLevel({ ...base, level: 'info' }), 'info');

  const { logger, lines } = captureLogger('warn');
  const audit = new AuditLog(logger);
  audit.record(base);
  audit.record({ event: 'bot_storage_unavailable', title: 'Storage', outcome: 'error', priority: 'critical', detail: 'disk full' });
  audit.record({ event: 'verification_awarded', title: 'Verified', outcome: 'awarded' });
  audit.record({ event: 'bot_online', title: 'Online', outcome: 'ready', priority: 'critical', level: 'info' });
  assert.deepEqual(lines.map(line => [line.event, line.level]), [['cherry_role_failed', 'warn'], ['bot_storage_unavailable', 'error']]);
  assert.equal(lines[1]!.detail, 'disk full');
});

test('console-only audit fields reach the console line but never the Discord sink or the core keys', async () => {
  const { logger, lines } = captureLogger('info');
  const audit = new AuditLog(logger);
  const delivered: AuditEvent[] = [];
  audit.setSink(async event => { delivered.push(event); });
  audit.record({ event: 'startup_failed', title: 'Startup failed', outcome: 'error', priority: 'critical',
    consoleFields: { stack: 'at initialise (file:///app/dist/index.js:1:1)', outcome: 'forged' } });
  await audit.flush();
  assert.equal(lines[0]!.stack, 'at initialise (file:///app/dist/index.js:1:1)');
  assert.equal(lines[0]!.outcome, 'error');
  assert.equal(lines[0]!.console_outcome, 'forged');
  assert.equal(delivered.length, 1);
});

test('a detached audit log keeps console copies and stops Discord delivery, queued records included', async () => {
  const { logger, lines } = captureLogger('info');
  const audit = new AuditLog(logger);
  const delivered: string[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  audit.setSink(async event => { await blocked; delivered.push(event.event); });
  audit.record({ event: 'first', title: 'First', outcome: 'ok' });
  audit.record({ event: 'second', title: 'Second', outcome: 'ok' });
  audit.detach();
  audit.record({ event: 'third', title: 'Third', outcome: 'ok' });
  release();
  await audit.flush();
  assert.deepEqual(delivered, ['first']);
  assert.deepEqual(lines.map(line => line.event), ['first', 'second', 'third']);
});
