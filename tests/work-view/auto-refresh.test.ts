import { afterEach, describe, expect, it, jest } from 'bun:test';
import { Database } from 'bun:sqlite';
import { setFakeSpawn } from '../helpers/fake-spawn.js';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AutoRefreshWorker } from '../../src/services/work-view/auto-refresh-worker.mjs';
import { buildRefreshTask, CAREFUL_RETRY_MODELS, FOCUS_ANSWER_SCHEMA, GROUPING_ANSWER_SCHEMA, parseAgentJson, STEP_MODELS } from '../../src/services/work-view/refresh-task.js';
import { readLedger, runCli } from '../../src/services/work-view/request-groups.mjs';
import { scratchDir } from '../helpers/scratch-dir.js';
import { everyRequestInOther, focusInputFrom, focusWriter, isOtherPass } from '../helpers/fake-focus-writer.js';
import { FOCUS_BATCH } from '../../src/services/work-view/request-groups.mjs';
import { readFocus } from '../../src/services/work-view/data-source.mjs';

const DAY = 86400000, NOW = 100 * DAY;
afterEach(() => setFakeSpawn(null));
const key = (session: string) => JSON.stringify(['conversation', 'claude', session]);
const PLUGIN_ROOT = join(import.meta.dir, '..', '..', 'plugin');

function fixtureDatabase() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE sdk_sessions (id INTEGER PRIMARY KEY, platform_source TEXT, content_session_id TEXT, memory_session_id TEXT, project TEXT, user_prompt TEXT, started_at_epoch INTEGER);
    CREATE TABLE user_prompts (id INTEGER PRIMARY KEY, session_db_id INTEGER, prompt_number INTEGER, prompt_text TEXT, created_at_epoch INTEGER);
    CREATE TABLE tool_uses (id INTEGER PRIMARY KEY, session_db_id INTEGER, tool_name TEXT, tool_input TEXT, created_at_epoch INTEGER);
    CREATE TABLE observations (id INTEGER PRIMARY KEY, memory_session_id TEXT, type TEXT, title TEXT, subtitle TEXT, created_at_epoch INTEGER);
    CREATE TABLE work_state_entries (id INTEGER PRIMARY KEY, project TEXT, list_name TEXT, fields TEXT, created_at_epoch INTEGER);`);
  db.prepare('INSERT INTO sdk_sessions VALUES (?, ?, ?, ?, ?, ?, ?)').run(1, 'claude', 'a', 'm1', 'repo/tree', 'Build the release cards', NOW - 3 * DAY);
  db.prepare('INSERT INTO user_prompts (session_db_id, prompt_number, prompt_text, created_at_epoch) VALUES (?, ?, ?, ?)').run(1, 1, 'Build the release cards', NOW - 3 * DAY);
  return db;
}

function saveGoals(database: Database, generatedAt: string) {
  const write = database.prepare('INSERT INTO work_state_entries (project, list_name, fields, created_at_epoch) VALUES (?, ?, ?, ?)');
  write.run('owner', 'owner-goals', JSON.stringify({ human_summary: 'Ship the cards.', generated_at: generatedAt }), 1);
  write.run('owner', 'owner-goals', JSON.stringify({ task: 'Focus area: Cards', status: 'todo', goal_kind: 'focus-area', rank: 1, title: 'Cards', goal: 'Release cards people can read.', focus_area_id: 'fa_cards0000001' }), 2);
  write.run('owner', 'owner-goals', JSON.stringify({ task: 'Ask: Ship cards', status: 'todo', goal_kind: 'ask', rank: 1, title: 'Ship cards', focus_area: 'Cards', focus_area_id: 'fa_cards0000001' }), 3);
}

/** The Cards area as the owner-goals save suggested it in My Focus. */
function saveFocusArea(database: Database) {
  database.prepare('INSERT INTO work_state_entries (project, list_name, fields, created_at_epoch) VALUES (?, ?, ?, ?)').run('owner', 'my-focus', JSON.stringify({
    task: 'Focus area: fa_cards0000001', focus_area_id: 'fa_cards0000001', name: 'Cards', goal: 'Release cards people can read.', status: 'suggested',
    priority_rank: 1, owner_rank: null, source: 'owner-goals', merged_into: null, evidence: null, decided_by: 'system' }), 4);
}

/** A database handle the worker may close without closing the shared fixture. */
const handle = (database: Database) => () => ({ prepare: database.prepare.bind(database), close() {} });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe('automatic refresh scheduler', () => {
  it('starts one run when something is due, never a second while it runs, and records the result', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-refresh-'));
    try {
      const database = fixtureDatabase();
      let now = NOW;
      const jobs: Array<{ needs: any; reason: string }> = [];
      const finish = deferred<any>();
      const worker = new AutoRefreshWorker({ localDeviceId: () => '', dir, openDatabase: handle(database), now: () => now, runJob: job => { jobs.push(job); return finish.promise; } });
      const first = worker.check();
      await Promise.resolve(); await Promise.resolve();
      expect(worker.status()).toMatchObject({ state: 'running', pid: process.pid, reason: 'scheduled', needs: { ungrouped: 1, goalsStale: true, needed: true } });
      // A long run is never killed or replaced: weeks of checks later it is still the one run.
      for (let check = 0; check < 5; check++) { now += 7 * DAY; expect(await worker.check()).toBe('running'); }
      expect(await worker.runNow({ reason: 'setup-scan' })).toBe('running');
      expect(jobs).toHaveLength(1);
      expect(worker.status().state).toBe('running');
      const steps = [{ step: 'review', agent: 'claude-code', startedAt: new Date(NOW).toISOString(), finishedAt: new Date(now).toISOString(), groups: 1 }];
      finish.resolve({ state: 'ok', agent: 'claude-code', result: 'Reviewed 1 request.', error: null, steps });
      expect(await first).toBe('ok');
      expect(worker.status()).toMatchObject({ state: 'ok', agent: 'claude-code', result: 'Reviewed 1 request.', error: null, startedAt: new Date(NOW).toISOString(), finishedAt: new Date(now).toISOString(), steps });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('nothing due: no run, and the status says idle', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-refresh-'));
    try {
      const database = fixtureDatabase();
      saveGoals(database, new Date(NOW).toISOString());
      writeFileSync(join(dir, 'request-groups.json'), JSON.stringify({ version: 1, conversations: {}, groups: {}, ignored: { [key('a')]: 'not a goal' } }));
      let ran = false;
      const worker = new AutoRefreshWorker({ localDeviceId: () => '', dir, openDatabase: handle(database), now: () => NOW, runJob: async () => { ran = true; return { state: 'ok', agent: null, result: null, error: null }; } });
      expect(await worker.check()).toBe('idle');
      expect(ran).toBe(false);
      expect(worker.status()).toMatchObject({ state: 'idle', needs: { needed: false } });
      // The install funnel's runNow after a re-scan that found nothing new starts no agent either.
      expect(await worker.runNow({ reason: 'setup-scan' })).toBe('idle');
      expect(ran).toBe(false);
      // Once something is due (a new conversation), runNow runs right away instead of at the next check.
      writeFileSync(join(dir, 'request-groups.json'), JSON.stringify({ version: 1, conversations: {}, groups: {}, ignored: {} }));
      expect(await worker.runNow({ reason: 'setup-scan' })).toBe('ok');
      expect(ran).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('no logged-in agent: waiting-for-agent, then runs on the check after one appears', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-refresh-'));
    try {
      // runAgentTask detects agents once per run and answers waiting-for-agent without running anything.
      let agentInstalled = false;
      const worker = new AutoRefreshWorker({ localDeviceId: () => '', dir, openDatabase: handle(fixtureDatabase()), now: () => NOW, runJob: async () => agentInstalled
        ? { state: 'ok', agent: 'codex', result: 'done', error: null }
        : { state: 'waiting-for-agent', agent: null, result: null, error: 'No logged-in Claude Code, Codex or Gemini on this computer yet.' } });
      expect(await worker.check()).toBe('waiting-for-agent');
      expect(worker.status()).toMatchObject({ state: 'waiting-for-agent', error: 'No logged-in Claude Code, Codex or Gemini on this computer yet.', nextAt: new Date(NOW + 10 * 60000).toISOString() });
      agentInstalled = true;
      expect(await worker.check()).toBe('ok');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('turned off, it never checks; a run cut off by a restart is reported as failed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-refresh-'));
    try {
      const database = fixtureDatabase();
      let enabled = false;
      const worker = new AutoRefreshWorker({ localDeviceId: () => '', dir, openDatabase: handle(database), now: () => NOW, enabled: () => enabled, runJob: async () => ({ state: 'failed', agent: 'gemini', result: null, error: 'gemini exited 1' }) });
      expect(await worker.check()).toBe('disabled');
      expect(worker.status()).toBeNull();
      enabled = true;
      saveGoals(database, new Date(NOW).toISOString());
      writeFileSync(join(dir, 'request-groups.json'), JSON.stringify({ version: 1, conversations: {}, groups: {}, ignored: { [key('a')]: 'not a goal' } }));
      writeFileSync(join(dir, 'refresh.json'), JSON.stringify({ state: 'running', pid: 2 ** 22 + 12345, startedAt: new Date(NOW - DAY).toISOString() }));
      expect(await worker.check()).toBe('idle');
      expect(worker.status()).toMatchObject({ state: 'failed', error: 'The previous refresh stopped before finishing.' });
      writeFileSync(join(dir, 'request-groups.json'), JSON.stringify({ version: 1, conversations: {}, groups: {}, ignored: {} }));
      expect(await worker.runNow({ reason: 'manual' })).toBe('failed');
      expect(worker.status()).toMatchObject({ state: 'failed', agent: 'gemini', error: 'gemini exited 1' });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // husni fork: checks run on an interval from start(), so nextAt is its next tick and not when a run finished plus the interval.
  const CHECK_MS = 30 * 60000;
  const settle = async () => { for (let turn = 0; turn < 20; turn++) await Promise.resolve(); };

  it('names the interval\'s next tick as nextAt, however long a run took', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-refresh-'));
    jest.useFakeTimers();
    let now = NOW;
    let finish = deferred<any>();
    const worker = new AutoRefreshWorker({ localDeviceId: () => '', dir, openDatabase: handle(fixtureDatabase()), checkMs: CHECK_MS, now: () => now, runJob: () => finish.promise });
    try {
      worker.start();
      await settle();
      expect(worker.status()).toMatchObject({ state: 'running', nextAt: null });
      now = NOW + 4 * 60000;
      finish.resolve({ state: 'ok', agent: 'claude-code', result: 'done', error: null });
      await settle();
      expect(worker.status()).toMatchObject({ state: 'ok', finishedAt: new Date(NOW + 4 * 60000).toISOString(), nextAt: new Date(NOW + CHECK_MS).toISOString() });
      // The interval fires on time, and the run it starts names the tick after it.
      finish = deferred<any>();
      now = NOW + CHECK_MS;
      jest.advanceTimersByTime(CHECK_MS);
      await settle();
      expect(worker.status()).toMatchObject({ state: 'running', startedAt: new Date(NOW + CHECK_MS).toISOString() });
      now = NOW + CHECK_MS + 7 * 60000;
      finish.resolve({ state: 'failed', agent: 'claude-code', result: null, error: 'review refused' });
      await settle();
      expect(worker.status()).toMatchObject({ state: 'failed', nextAt: new Date(NOW + 2 * CHECK_MS).toISOString() });
    } finally { worker.close(); jest.useRealTimers(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('names the interval\'s next tick as nextAt on a check that finds nothing due', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-refresh-'));
    jest.useFakeTimers();
    let now = NOW;
    const database = fixtureDatabase();
    saveGoals(database, new Date(NOW).toISOString());
    writeFileSync(join(dir, 'request-groups.json'), JSON.stringify({ version: 1, conversations: {}, groups: {}, ignored: { [key('a')]: 'not a goal' } }));
    const worker = new AutoRefreshWorker({ localDeviceId: () => '', dir, openDatabase: handle(database), checkMs: CHECK_MS, now: () => now, runJob: async () => ({ state: 'ok', agent: null, result: null, error: null }) });
    try {
      now = NOW + 1500;
      worker.start();
      await settle();
      expect(worker.status()).toMatchObject({ state: 'idle', nextAt: new Date(NOW + 1500 + CHECK_MS).toISOString() });
      now = NOW + 1500 + CHECK_MS + 40;
      jest.advanceTimersByTime(CHECK_MS);
      await settle();
      expect(worker.status()).toMatchObject({ state: 'idle', checkedAt: new Date(now).toISOString(), nextAt: new Date(NOW + 1500 + 2 * CHECK_MS).toISOString() });
    } finally { worker.close(); jest.useRealTimers(); rmSync(dir, { recursive: true, force: true }); }
  });
});

// husni fork: the shapes of real answers kept in failed-answers on proxenos.
describe('parseAgentJson', () => {
  const answer = { reviews: [{ groupId: 'g_1', outcome: { changes: [{ what: 'a "quoted" ]}', evidence: ['1', '2'] }] } }] };
  const body = JSON.stringify(answer).slice(0, -']}]}}]}'.length);

  it('puts right the brackets that close an answer, whatever is wrong with them', () => {
    expect(parseAgentJson(`${body}]}]}}]}`)).toEqual(answer);
    for (const [wrong, closing] of [['one missing', ']}]}]}'], ['one too many', ']}]}}]}]}'], ['a wrong one between', ']}]}]}]}'], ['out of order', ']}]}}}]'], ['spaced', ']}]} ]\n}'], ['the last one missing', ']}]}}]']] as const) {
      expect([wrong, parseAgentJson(`${body}${closing}`)]).toEqual([wrong, answer]);
      expect([wrong, parseAgentJson(`Here it is:\n\`\`\`json\n${body}${closing}\n\`\`\``)]).toEqual([wrong, answer]);
    }
    expect(parseAgentJson(`${body}]}]}]}]}</final`)).toEqual(answer);
    // Recorded Oct 23 from Codex: its last array is closed twice.
    const recorded = parseAgentJson(readFileSync(join(import.meta.dir, '..', 'fixtures', 'codex', 'grouping-answer-malformed.txt'), 'utf8'));
    expect(recorded.groups.map((group: any) => [group.title, group.conversations.length])).toEqual([['Release cards for My Work', 1], ['Check whether the old branch is still needed', 1]]);
    expect(recorded.ignored).toHaveLength(2);
  });

  it('refuses an answer that was cut off, or is broken before its end', () => {
    // Cut off: more than one bracket is missing, so what was left out is unknown.
    expect(() => parseAgentJson(`${body}]}]`)).toThrow(/JSON Parse error/);
    expect(() => parseAgentJson('{"reviews":[{"groupId":"g_1","milestones":[{"text":"a"},{"text":"b"},{"te')).toThrow(/JSON Parse error/);
    expect(() => parseAgentJson('{"reviews":[{"groupId":"g_1","evidence":["1"]},{"groupId":"g_2","sum')).toThrow(/JSON Parse error/);
    // A bracket is wrong between two reviews.
    expect(() => parseAgentJson('{"reviews":[{"groupId":"g_1","outcome":{"changes":[]},{"groupId":"g_2"}]}')).toThrow(/JSON Parse error/);
    expect(() => parseAgentJson('{"reviews":[{"groupId":"g_1"}]},{"groupId":"g_2"}]}')).toThrow(/JSON Parse error/);
    expect(() => parseAgentJson('{"narrative":"never closed}]}')).toThrow(/JSON Parse error/);
    expect(() => parseAgentJson('No JSON here.')).toThrow('The answer held no JSON object.');
  });
});

describe('refresh task', () => {
  it('Claude Code gets only read-only tools: Read, Grep, Glob and memory search, with no Bash, Write or bypass', () => {
    const task = buildRefreshTask({ localDeviceId: () => '', needs: { due: 2, ungrouped: 1, goalsStale: true, unplaced: 0, needed: true }, reason: 'scheduled', dataDir: '/data', ledgerDir: '/data/work-view', pluginRoot: '/plugin', openDatabase: handle(fixtureDatabase()), now: () => NOW });
    const { claudeCode } = task;
    // The work-view folder, not the data dir that holds .env and settings.json.
    expect(task.cwd).toBe('/data/work-view');
    expect(claudeCode.plugins).toEqual([{ type: 'local', path: '/plugin' }]);
    expect(claudeCode.tools).toEqual(['Read', 'Grep', 'Glob']);
    // File tools are approved per call, only inside the work-view folder.
    expect(claudeCode.readableFolders).toEqual(['/data/work-view']);
    expect(claudeCode.allowedTools.filter(tool => ['Read', 'Grep', 'Glob'].includes(tool))).toEqual([]);
    expect(claudeCode.allowedTools).toContain('mcp__plugin_claude-mem_mcp-search__search');
    expect(claudeCode.allowedTools).toContain('mcp__plugin_claude-mem_mcp-search__work_state_read');
    // No raw work-state writes: they would skip the skills' validators.
    expect(claudeCode.allowedTools.filter(tool => /Bash|Write|Edit|work_state_write|save_memory|smart_search|smart_outline|smart_unfold|Agent|Skill/.test(tool))).toEqual([]);
    expect(JSON.stringify(task)).not.toMatch(/bypass|dangerous/i);
  });

  it('every backend (read-only): the worker groups, reviews and retells from the agent\'s JSON through the validators', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-refresh-inline-'));
    try {
      const database = fixtureDatabase();
      const task = buildRefreshTask({ localDeviceId: () => '', needs: { due: 0, ungrouped: 1, goalsStale: false, unplaced: 0, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW, saveFocus: focusWriter(database).save });
      const prompts: string[] = [];
      const models: unknown[] = [];
      let reviewAnswers = 0;
      let suppliedBasis: { checkedThrough: string; conversations: string[] } | null = null;
      const ask = async (prompt: string, stepModels: unknown) => {
        prompts.push(prompt);
        models.push(stepModels);
        expect(prompt).toMatch(/read-only sandbox/);
        // Codex and Gemini run without MCP servers: no instruction to search memory, the evidence is inline.
        expect(prompt).toMatch(/You have no memory tools/);
        expect(prompt).not.toMatch(/with its MCP tools/);
        expect(prompt).not.toContain('${CLAUDE_SKILL_DIR}');
        const file = /is in (\S+\.json)/.exec(prompt)?.[1];
        if (prompt.includes('Do only section 1')) return '```json\n{"groups": [{"title": "Release cards", "conversations": [' + JSON.stringify(key('a')) + ']}]}\n```';
        if (prompt.includes("Do only section 2")) {
          const supplied = prompt.split(`--- ${file} ---\n`)[1];
          expect(supplied).toBeDefined();
          // The re-ask supplies the refused review as a second file.
          const [show] = JSON.parse(supplied.split('\n\n--- ')[0]);
          suppliedBasis = show.reviewBasis;
          // husni fork: the model is told to leave reviewBasis out; the refresh copies it from show.
          expect(prompt).toMatch(/without reviewBasis: the refresh copies it from that group's show output/);
          // The skill text the prompt carries says the same, so the two instructions agree.
          expect(prompt).toContain('When the automatic refresh asks for reviews without `reviewBasis`, leave it out: the refresh copies it from `show` itself.');
          // The first answer leaves the summary empty; the refusal is sent back and fixed.
          if (reviewAnswers++ === 0) return JSON.stringify({ reviews: [{ groupId: show.groupId, state: 'in-progress', percent: 40, summary: '' }] });
          expect(prompt).toMatch(/refused for these groups/);
          expect(prompt).toContain(`--- ${/The refused reviews are in (\S+\.json)/.exec(prompt)![1]} ---`);
          // A reviewBasis the model sends anyway is replaced with the one show gave.
          return JSON.stringify({ reviews: [{ groupId: show.groupId, state: 'in-progress', percent: 40, summary: 'Cards are being built.', reviewBasis: { checkedThrough: '2000-01-01T00:00:00.000Z', conversations: [] } }] });
        }
        if (prompt.includes('Do only section 3')) return everyRequestInOther(prompt);
        if (prompt.includes('Do only section 4')) return JSON.stringify({ narrative: 'One request is under way.', preferences: [] });
        throw new Error(`Unexpected prompt: ${prompt.slice(-200)}`);
      };
      expect(await task.run(ask, 'gemini')).toBe('1 new conversations grouped, 1 requests reviewed, 1 requests placed, story written.');
      const ledger = readLedger(dir);
      expect(Object.values(ledger.groups.groups).map((group: any) => group.title)).toEqual(['Release cards']);
      expect(Object.values(ledger.progress).map((review: any) => review.percent)).toEqual([40]);
      expect(Object.values(ledger.progress).map((review: any) => [review.reviewedThrough, review.reviewedConversations]))
        .toEqual([[suppliedBasis!.checkedThrough, suppliedBasis!.conversations]]);
      expect(ledger.story.narrative).toBe('One request is under way.');
      // Grouping and the focus step run on the light models; reviews and the story on the careful ones.
      // The focus step asks twice: place the request, then propose from Other (where it landed).
      // husni fork: the refused review is asked again on the retry models (Claude Code's opus).
      expect(models).toEqual([STEP_MODELS.grouping, STEP_MODELS.review, CAREFUL_RETRY_MODELS, STEP_MODELS.focus, STEP_MODELS.focus, STEP_MODELS.story]);
      expect(CAREFUL_RETRY_MODELS).toEqual({ 'claude-code': { model: 'opus' }, codex: {}, gemini: { model: 'flash' } });
      expect(STEP_MODELS.focus).toBe(STEP_MODELS.grouping);
      expect(STEP_MODELS.grouping).toEqual({ 'claude-code': { model: 'haiku' }, codex: { model: 'gpt-6-luna', reasoningEffort: 'low' }, gemini: { model: 'flash-lite' } });
      expect(STEP_MODELS.review).toEqual({ 'claude-code': { model: 'sonnet' }, codex: {}, gemini: { model: 'flash' } });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('Codex grouping answers', () => {
  const FIXTURES = join(import.meta.dir, '..', 'fixtures', 'codex');
  const groupingTask = (dir: string, database: Database) => buildRefreshTask({ localDeviceId: () => '', needs: { due: 0, ungrouped: 1, goalsStale: false, unplaced: 0, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW, saveFocus: focusWriter(database).save });

  it('grouping asks for the apply schema, and a schema-shaped Codex answer is saved', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-refresh-codex-schema-'));
    try {
      const database = fixtureDatabase();
      const schemas: unknown[] = [];
      const ask = async (prompt: string, _models: unknown, schema?: unknown) => {
        schemas.push(schema);
        if (prompt.includes('Do only section 1')) return readFileSync(join(FIXTURES, 'grouping-answer-schema.txt'), 'utf8');
        if (prompt.includes('Do only section 2')) {
          const [show] = JSON.parse(readFileSync(/is in (\S+\.json)/.exec(prompt)![1], 'utf8'));
          return JSON.stringify({ reviews: [{ groupId: show.groupId, state: 'in-progress', percent: 10, summary: 'Started.', reviewBasis: show.reviewBasis }] });
        }
        if (prompt.includes('Do only section 3')) return everyRequestInOther(prompt);
        return JSON.stringify({ narrative: 'Started.', preferences: [] });
      };
      expect(await groupingTask(dir, database).run(ask, 'codex')).toBe('1 new conversations grouped, 1 requests reviewed, 1 requests placed, story written.');
      expect(schemas[0]).toBe(GROUPING_ANSWER_SCHEMA);
      expect(Object.values(readLedger(dir).groups.groups).map((group: any) => group.title)).toEqual(['Release cards for My Work']);
      // Strict structured output: every object lists all its properties as required and allows no others.
      const objects: any[] = [];
      const walk = (node: any) => { if (node?.type === 'object') objects.push(node); for (const value of Object.values(node ?? {})) if (value && typeof value === 'object') walk(value); };
      walk(GROUPING_ANSWER_SCHEMA);
      expect(objects.length).toBe(4);
      for (const object of objects) { expect(object.additionalProperties).toBe(false); expect(object.required).toEqual(Object.keys(object.properties)); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('an answer broken before its end fails loudly with the raw answer kept', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-refresh-codex-malformed-'));
    try {
      const malformed = readFileSync(join(FIXTURES, 'grouping-answer-malformed.txt'), 'utf8').replace('],"ignored"', ']],"ignored"');
      expect(malformed).toContain(']],"ignored"');
      const prompts: string[] = [];
      const ask = async (prompt: string) => { prompts.push(prompt); return malformed; };
      const error = await groupingTask(dir, fixtureDatabase()).run(ask, 'codex').then(() => null, failure => failure as Error);
      expect(error?.message).toMatch(/^grouping \(raw answer: .+failed-answers.+-grouping-codex\.txt\): JSON Parse error/);
      expect(readFileSync(/\(raw answer: (.+?\.txt)\)/.exec(error!.message)![1], 'utf8')).toBe(malformed);
      // Asked once more with the reason before failing; nothing was grouped.
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toMatch(/Your previous answer was refused: JSON Parse error/);
      expect(Object.keys(readLedger(dir).groups.groups)).toEqual([]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('focus step', () => {
  /** Sessions b.. as one-conversation requests beside the fixture's a, applied to the ledger. */
  function requests(database: Database, dir: string, sessions: string[]) {
    sessions.forEach((session, index) => {
      database.prepare('INSERT INTO sdk_sessions VALUES (?, ?, ?, ?, ?, ?, ?)').run(index + 2, 'claude', session, `m${index + 2}`, 'repo/tree', `Build feature ${session}`, NOW - 2 * DAY);
      database.prepare('INSERT INTO user_prompts (session_db_id, prompt_number, prompt_text, created_at_epoch) VALUES (?, ?, ?, ?)').run(index + 2, 1, `Build feature ${session}`, NOW - 2 * DAY);
    });
    const decisions = join(dir, 'decisions.json');
    writeFileSync(decisions, JSON.stringify({ groups: ['a', ...sessions].map(session => ({ title: `Request ${session}`, conversations: [key(session)] })) }));
    runCli(['apply', decisions], { dir, database, now: NOW, print: () => {} });
  }
  const reviewAll = (prompt: string) => {
    const shows = JSON.parse(readFileSync(/is in (\S+\.json)/.exec(prompt)![1], 'utf8'));
    return JSON.stringify({ reviews: shows.map((show: any) => ({ groupId: show.groupId, state: 'in-progress', percent: 10, summary: 'Started.', reviewBasis: show.reviewBasis })) });
  };

  it('runs where Align used to, on the light model: places with focus-input inline, then proposes from Other, through the worker\'s write', async () => {
    const dir = scratchDir('auto-refresh-focus');
    try {
      const database = fixtureDatabase();
      saveGoals(database, new Date(NOW).toISOString());
      saveFocusArea(database);
      requests(database, dir, ['b', 'c']);
      const writer = focusWriter(database);
      const task = buildRefreshTask({ localDeviceId: () => '', needs: { due: 3, ungrouped: 0, goalsStale: false, unplaced: 3, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW, saveFocus: writer.save });
      const steps: Array<{ prompt: string; models: unknown; schema: unknown }> = [];
      let placeAnswers = 0;
      const ask = async (prompt: string, models: unknown, schema?: unknown) => {
        steps.push({ prompt, models, schema });
        if (prompt.includes('Do only section 2')) return reviewAll(prompt);
        if (isOtherPass(prompt)) {
          const other = focusInputFrom(prompt);
          expect(other.other.map((request: any) => request.anchor)).toEqual([key('b'), key('c')]);
          return JSON.stringify({ placements: [], proposals: [{ kind: 'new', name: 'Polish', goal: 'The release looks finished.', about: 'Spacing and copy fixes.', anchors: [key('b'), key('c')], sameAs: null, evidence: 'Both are steps of finishing the release.' }] });
        }
        if (prompt.includes('Do only section 3')) {
          const input = focusInputFrom(prompt);
          expect(JSON.parse(readFileSync(/also saved in (\S+\.json)/.exec(prompt)![1], 'utf8'))).toEqual(input);
          expect(input.areas.map((area: any) => area.focusAreaId)).toEqual(['fa_cards0000001']);
          expect(input.requests[0]).toMatchObject({ conversations: 1, conversationAsks: ['Build the release cards'] });
          expect(prompt).toContain(`Place each of these 3 requests exactly once, by its "anchor": ${[key('a'), key('b'), key('c')].join(', ')}.`);
          // The first answer names an area id that does not exist: refused by the validator, not filed under Other.
          if (placeAnswers++ === 0) return JSON.stringify({ placements: [{ anchor: key('a'), focusAreaId: 'fa_made_up', evidence: 'x' }, { anchor: key('b'), focusAreaId: 'other', evidence: 'y' }, { anchor: key('c'), focusAreaId: 'other', evidence: 'z' }], proposals: [] });
          expect(prompt).toMatch(/Your previous answer was refused: placements\[0\] names "fa_made_up", which is not a listed focus area/);
          return JSON.stringify({ placements: [{ anchor: key('a'), focusAreaId: 'fa_cards0000001', evidence: 'Release cards are the Cards area.' }, { anchor: key('b'), focusAreaId: 'other', evidence: 'Spacing.' }, { anchor: key('c'), focusAreaId: 'other', evidence: 'Copy.' }], proposals: [] });
        }
        return JSON.stringify({ narrative: 'Started.', preferences: [] });
      };
      expect(await task.run(ask, 'codex')).toBe('3 requests reviewed, 3 requests placed, 1 focus areas suggested, story written.');
      const focusSteps = steps.filter(step => step.prompt.includes('Do only section 3'));
      expect(focusSteps).toHaveLength(3);
      for (const step of focusSteps) { expect(step.models).toBe(STEP_MODELS.focus); expect(step.schema).toBe(FOCUS_ANSWER_SCHEMA); }
      expect(steps.map(step => /Do only section (\d)/.exec(step.prompt)?.[1] ?? 'review')).toEqual(['2', '3', '3', '3', '4']);
      expect(task.steps.map(timing => timing.step)).toEqual(['review', 'focus', 'focus', 'story']);
      // Only accepted answers reached the worker's write: the placement batch and the Other pass.
      expect(writer.bodies).toHaveLength(2);
      const focus = readFocus(database, { localDeviceId: '' });
      const proposed = focus.focusAreas.find(area => area.name === 'Polish')!;
      expect(proposed).toMatchObject({ status: 'suggested', source: 'clustering', decidedBy: 'system' });
      expect([key('a'), key('b'), key('c')].map(anchor => focus.focusAreaIdByAnchor.get(anchor))).toEqual(['fa_cards0000001', proposed.focusAreaId, proposed.focusAreaId]);
      const objects: any[] = [];
      const walk = (node: any) => { if (node?.type === 'object') objects.push(node); for (const value of Object.values(node ?? {})) if (value && typeof value === 'object') walk(value); };
      walk(FOCUS_ANSWER_SCHEMA);
      expect(objects.length).toBe(3);
      for (const object of objects) { expect(object.additionalProperties).toBe(false); expect(object.required).toEqual(Object.keys(object.properties)); }
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it(`places in batches of ${FOCUS_BATCH}, each saved before the next; a refused batch fails the step but the story still runs`, async () => {
    const dir = scratchDir('auto-refresh-focus-batches');
    try {
      const database = fixtureDatabase();
      const sessions = Array.from({ length: FOCUS_BATCH }, (_, index) => `s${index}`);
      requests(database, dir, sessions);
      const writer = focusWriter(database);
      const batches: number[] = [];
      let refuseSecond = true;
      const ask = async (prompt: string) => {
        if (prompt.includes('Do only section 2')) return reviewAll(prompt);
        if (isOtherPass(prompt)) return JSON.stringify({ placements: [], proposals: [] });
        if (prompt.includes('Do only section 3')) {
          const input = focusInputFrom(prompt);
          batches.push(input.requests.length);
          // The second batch's answers keep leaving a request out.
          if (batches.length > 1 && refuseSecond) return JSON.stringify({ placements: [], proposals: [] });
          return everyRequestInOther(prompt);
        }
        return JSON.stringify({ narrative: 'Under way.', preferences: [] });
      };
      const task = buildRefreshTask({ localDeviceId: () => '', needs: { due: FOCUS_BATCH + 1, ungrouped: 0, goalsStale: false, unplaced: FOCUS_BATCH + 1, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW, saveFocus: writer.save });
      const error = await task.run(ask, 'codex').then(() => null, failure => failure as Error);
      expect(error?.message).toMatch(/^focus \(raw answer: .+\): Place every request asked about; missing/);
      expect(batches).toEqual([FOCUS_BATCH, 1, 1]);
      // The first batch was saved; the story was written anyway.
      expect(readFocus(database, { localDeviceId: '' }).focusAreaIdByAnchor.size).toBe(FOCUS_BATCH);
      expect(readLedger(dir).story.narrative).toBe('Under way.');
      // The next refresh asks only for the one left.
      refuseSecond = false;
      batches.length = 0;
      const next = buildRefreshTask({ localDeviceId: () => '', needs: { due: 0, ungrouped: 0, goalsStale: false, unplaced: 1, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW, saveFocus: writer.save });
      expect(await next.run(ask, 'codex')).toBe('1 requests placed.');
      expect(batches).toEqual([1]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // husni fork: on proxenos one request whose narrative gpt-6-luna kept writing past 1200 characters stopped every run
  // before the focus step, so all 102 requests stayed "Sorting…".
  it('a review the model keeps getting wrong is reported after the focus step and the story, which still run', async () => {
    const dir = scratchDir('auto-refresh-review-refused');
    try {
      const database = fixtureDatabase();
      requests(database, dir, ['b', 'c']);
      const writer = focusWriter(database);
      const reviewModels: unknown[] = [];
      const ask = async (prompt: string, models?: unknown) => {
        if (prompt.includes('Do only section 2')) {
          reviewModels.push(models);
          const answer = JSON.parse(reviewAll(prompt));
          answer.reviews[0].narrative = 'x'.repeat(1600);
          return JSON.stringify(answer);
        }
        if (isOtherPass(prompt)) return JSON.stringify({ placements: [], proposals: [] });
        if (prompt.includes('Do only section 3')) return everyRequestInOther(prompt);
        return JSON.stringify({ narrative: 'Under way.', preferences: [] });
      };
      const task = buildRefreshTask({ localDeviceId: () => '', needs: { due: 3, ungrouped: 0, goalsStale: false, unplaced: 3, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW, saveFocus: writer.save });
      const error = await task.run(ask, 'codex').then(() => null, failure => failure as Error);
      expect(error?.message).toMatch(/^reviews \(raw answer: .+failed-answers.+-review-g_[0-9a-f]{12}-codex\.txt\): g_[0-9a-f]{12}: narrative is 1600 characters; it must be 1–1200/);
      // husni fork: the last raw answer is kept, as a refused step's is.
      expect(readFileSync(/\(raw answer: (.+?\.txt)\)/.exec(error!.message)![1], 'utf8')).toContain('x'.repeat(1600));
      // husni fork: the second ask, for the refused request only, goes to the retry models.
      expect(reviewModels).toEqual([STEP_MODELS.review, CAREFUL_RETRY_MODELS]);
      expect(Object.keys(readLedger(dir).progress)).toHaveLength(2);
      expect(readFocus(database, { localDeviceId: '' }).focusAreaIdByAnchor.size).toBe(3);
      expect(readLedger(dir).story.narrative).toBe('Under way.');
      expect(task.steps.map(timing => timing.step)).toEqual(['review', 'focus', 'focus', 'story']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  // husni fork: a review one milestone past a full list was asked for again with the refusal alone, amended the same
  // saved review again and came back one past it again, run after run.
  it('a refused review is handed back to be corrected, for the refused request only', async () => {
    const dir = scratchDir('auto-refresh-review-corrected');
    try {
      const database = fixtureDatabase();
      requests(database, dir, ['b', 'c']);
      const writer = focusWriter(database);
      const reviewPrompts: string[] = [];
      let refused: any = null, handedBack: any = null;
      const milestones = Array.from({ length: 13 }, (_, index) => ({ at: new Date(NOW - (13 - index) * 1000).toISOString(), text: `Milestone ${index + 1}`, evidence: [] }));
      const ask = async (prompt: string) => {
        if (prompt.includes('Do only section 2')) {
          reviewPrompts.push(prompt);
          if (reviewPrompts.length === 1) {
            const answer = JSON.parse(reviewAll(prompt));
            refused = answer.reviews[0] = { ...answer.reviews[0], milestones };
            return JSON.stringify(answer);
          }
          handedBack = JSON.parse(readFileSync(/The refused reviews are in (\S+\.json)/.exec(prompt)![1], 'utf8'));
          return JSON.stringify({ reviews: handedBack.reviews.map((review: any) => ({ ...review, milestones: review.milestones.slice(1) })) });
        }
        if (isOtherPass(prompt)) return JSON.stringify({ placements: [], proposals: [] });
        if (prompt.includes('Do only section 3')) return everyRequestInOther(prompt);
        return JSON.stringify({ narrative: 'Under way.', preferences: [] });
      };
      const task = buildRefreshTask({ localDeviceId: () => '', needs: { due: 3, ungrouped: 0, goalsStale: false, unplaced: 3, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW, saveFocus: writer.save });
      await task.run(ask, 'claude-code');
      expect(reviewPrompts).toHaveLength(2);
      expect(reviewPrompts[0]).not.toContain('The refused reviews are in');
      expect(reviewPrompts[1]).toContain(`${refused.groupId}: milestones has 13 entries; it must have at most 12. Merge or drop at least 1.`);
      expect(handedBack).toEqual({ reviews: [refused] });
      const { progress } = readLedger(dir);
      expect(Object.keys(progress)).toHaveLength(3);
      expect(progress[refused.groupId].milestones.map((milestone: any) => milestone.text)).toEqual(milestones.slice(1).map(milestone => milestone.text));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  /** A refresh whose story answers come from `story`, called with each story prompt in turn. */
  async function storyRun(name: string, story: (prompt: string, call: number) => unknown) {
    const dir = scratchDir(name);
    const database = fixtureDatabase();
    requests(database, dir, ['b', 'c']);
    const writer = focusWriter(database);
    const storyModels: unknown[] = [];
    const ask = async (prompt: string, models?: unknown) => {
      if (prompt.includes('Do only section 2')) return reviewAll(prompt);
      if (isOtherPass(prompt)) return JSON.stringify({ placements: [], proposals: [] });
      if (prompt.includes('Do only section 3')) return everyRequestInOther(prompt);
      storyModels.push(models);
      return JSON.stringify(story(prompt, storyModels.length));
    };
    const task = buildRefreshTask({ localDeviceId: () => '', needs: { due: 3, ungrouped: 0, goalsStale: false, unplaced: 3, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW, saveFocus: writer.save });
    const outcome = await task.run(ask, 'claude-code').then(result => ({ result, error: null }), error => ({ result: null, error: error as Error }));
    return { dir, storyModels, ...outcome };
  }
  const preference = { preference: 'Ship small changes.', kind: 'directive', supportCount: 2, quotes: [] };

  // husni fork: a story past the limit's tolerance (a quarter over 12,000) is refused, and the retry on the retry models
  // condenses that answer. Asked again with the refusal alone, it wrote the update afresh and overran as much (proxenos,
  // 12 runs from Nov 3 to Nov 5, at 15,098 to 17,888 characters).
  it('a story refused for its length is condensed from the refused answer on the retry models, keeping its preferences', async () => {
    let refused: unknown = null;
    const run = await storyRun('auto-refresh-story-condensed', (prompt, call) => {
      if (call === 1) return { narrative: 'x'.repeat(15001), preferences: [preference] };
      expect(prompt).not.toContain('Do only section 4');
      expect(prompt).toContain('was refused: narrative is 15001 characters; it must be 1–12000. Cut at least 3001 characters.');
      expect(prompt).toContain('Condense the refused "narrative" to at most 12000 characters: it is 15001, so cut at least 3001.');
      expect(prompt).toMatch(/the `story-input` it was written from is in \S+-story-input\.json\./);
      refused = JSON.parse(readFileSync(/The refused answer is in (\S+\.json)/.exec(prompt)![1], 'utf8'));
      return { narrative: 'Under way.' };
    });
    try {
      expect(run.error).toBeNull();
      expect(run.result).toMatch(/story written\.$/);
      expect(refused).toEqual({ narrative: 'x'.repeat(15001), preferences: [preference] });
      expect(run.storyModels).toEqual([STEP_MODELS.story, CAREFUL_RETRY_MODELS]);
      const saved = readLedger(run.dir).story;
      expect(saved.narrative).toBe('Under way.');
      expect(saved.preferences).toEqual([preference]);
    } finally { rmSync(run.dir, { recursive: true, force: true }); }
  });

  it('a story refused for anything but its length is asked again with the refusal, as before', async () => {
    const run = await storyRun('auto-refresh-story-refused', (prompt, call) => {
      if (call === 1) return { narrative: '', preferences: [] };
      expect(prompt).toContain('Do only section 4');
      expect(prompt).toContain('Your previous answer was refused: narrative must be 1–12000 characters.');
      return { narrative: 'Under way.', preferences: [] };
    });
    try {
      expect(run.error).toBeNull();
      expect(run.storyModels).toEqual([STEP_MODELS.story, CAREFUL_RETRY_MODELS]);
      expect(readLedger(run.dir).story.narrative).toBe('Under way.');
    } finally { rmSync(run.dir, { recursive: true, force: true }); }
  });

  it('a condensed story still past the tolerance fails the step, with the condensed answer kept', async () => {
    const run = await storyRun('auto-refresh-story-still-long', (_prompt, call) =>
      call === 1 ? { narrative: 'x'.repeat(15001), preferences: [] } : { narrative: 'y'.repeat(15002) });
    try {
      expect(run.error?.message).toMatch(/^story \(raw answer: .+failed-answers.+-story-claude-code\.txt\): narrative is 15002 characters; it must be 1–12000\. Cut at least 3002 characters\.$/);
      expect(readFileSync(/\(raw answer: (.+?\.txt)\)/.exec(run.error!.message)![1], 'utf8')).toBe(JSON.stringify({ narrative: 'y'.repeat(15002) }));
      expect(readLedger(run.dir).story).toBeFalsy();
    } finally { rmSync(run.dir, { recursive: true, force: true }); }
  });

  it('nothing to place: no focus question; a worker failure is not re-asked', async () => {
    const dir = scratchDir('auto-refresh-focus-fail');
    try {
      const database = fixtureDatabase();
      requests(database, dir, []);
      let show: any;
      runCli(['show', Object.keys(readLedger(dir).groups.groups)[0]], { dir, database, now: NOW, print: value => { show = value; } });
      writeFileSync(join(dir, 'review.json'), JSON.stringify({ groupId: show.groupId, state: 'in-progress', percent: 10, summary: 'Started.', reviewBasis: show.reviewBasis }));
      runCli(['record-progress', join(dir, 'review.json')], { dir, database, now: NOW, print: () => {} });
      writeFileSync(join(dir, 'story.json'), JSON.stringify({ narrative: 'Started.', preferences: [], writtenAt: new Date(NOW + 1000).toISOString() }));
      let asked = 0;
      const unavailable = buildRefreshTask({ localDeviceId: () => '', needs: { due: 0, ungrouped: 0, goalsStale: false, unplaced: 1, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW,
        saveFocus: () => { throw new Error('Saving the focus step stopped after 1 of 2 rows: disk full'); } });
      const error = await unavailable.run(async prompt => { asked++; return everyRequestInOther(prompt); }, 'codex').then(() => null, failure => failure as Error);
      expect(error?.message).toBe('Saving the focus step stopped after 1 of 2 rows: disk full');
      expect(asked).toBe(1);
      const writer = focusWriter(database);
      const placed = buildRefreshTask({ localDeviceId: () => '', needs: { due: 0, ungrouped: 0, goalsStale: false, unplaced: 1, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW, saveFocus: writer.save });
      expect(await placed.run(async prompt => everyRequestInOther(prompt), 'codex')).toBe('1 requests placed.');
      const again = buildRefreshTask({ localDeviceId: () => '', needs: { due: 0, ungrouped: 0, goalsStale: false, unplaced: 0, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW, saveFocus: writer.save });
      expect(await again.run(async prompt => { throw new Error(`Unexpected prompt: ${prompt.slice(-100)}`); }, 'codex')).toBe('Nothing was due.');
      expect(() => buildRefreshTask({ needs: { due: 0, ungrouped: 0, goalsStale: false, unplaced: 0, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database) } as any)).toThrow(/sync device id/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('parallel reviews', () => {
  it('review batches run at the same time, and every batch is saved', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-refresh-parallel-'));
    try {
      const database = fixtureDatabase();
      const sessions = 'bcdefghij'.split('');
      sessions.forEach((session, index) => {
        database.prepare('INSERT INTO sdk_sessions VALUES (?, ?, ?, ?, ?, ?, ?)').run(index + 2, 'claude', session, `m${index + 2}`, 'repo/tree', `Build feature ${session}`, NOW - 2 * DAY);
        database.prepare('INSERT INTO user_prompts (session_db_id, prompt_number, prompt_text, created_at_epoch) VALUES (?, ?, ?, ?)').run(index + 2, 1, `Build feature ${session}`, NOW - 2 * DAY);
      });
      const decisions = join(dir, 'decisions.json');
      writeFileSync(decisions, JSON.stringify({ groups: ['a', ...sessions].map(session => ({ title: `Feature ${session}`, conversations: [key(session)] })) }));
      runCli(['apply', decisions], { dir, database, now: NOW, print: () => {} });
      const task = buildRefreshTask({ localDeviceId: () => '', needs: { due: 10, ungrouped: 0, goalsStale: false, unplaced: 0, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW, saveFocus: focusWriter(database).save });
      let inFlight = 0, most = 0;
      const bothAsked = deferred<void>();
      let lastPrompt = '';
      const ask = async (prompt: string) => {
        lastPrompt = prompt;
        if (prompt.includes('Do only section 4')) return JSON.stringify({ narrative: 'Ten features under way.' });
        if (prompt.includes('Do only section 3')) return everyRequestInOther(prompt);
        const shows = JSON.parse(readFileSync(/is in (\S+\.json)/.exec(prompt)![1], 'utf8'));
        most = Math.max(most, ++inFlight);
        if (most === 2) bothAsked.resolve();
        await bothAsked.promise;
        inFlight--;
        return JSON.stringify({ reviews: shows.map((show: any) => ({ groupId: show.groupId, state: 'in-progress', percent: 30, summary: 'Under way.', reviewBasis: show.reviewBasis })) });
      };
      expect(await task.run(ask, 'claude-code')).toBe('10 requests reviewed, 10 requests placed, story written.');
      expect(lastPrompt).toMatch(/Search claude-mem memory with its MCP tools/);
      expect(most).toBe(2);
      // refresh.json's run record gets one timing per step and review batch.
      expect(task.steps.map(timing => [timing.step, timing.agent, timing.groups])).toEqual([['review', 'claude-code', 8], ['review', 'claude-code', 2], ['focus', 'claude-code', undefined], ['focus', 'claude-code', undefined], ['story', 'claude-code', undefined]]);
      expect(task.steps.every(timing => timing.startedAt === new Date(NOW).toISOString() && timing.finishedAt === timing.startedAt)).toBe(true);
      expect(Object.keys(readLedger(dir).progress)).toHaveLength(10);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('incremental owner goals', () => {
  /** The prompt importer stand-in: 40 owner prompts, `newPrompts` of them since the saved goals; records each since minute. */
  function fakeOwnerPrompts(newPrompts: number, sinceMinutes: Array<string | null>) {
    return async (folder: string, sinceMinute: string | null) => {
      sinceMinutes.push(sinceMinute);
      mkdirSync(folder, { recursive: true });
      return { path: join(folder, 'owner-prompts.md'), ownerPrompts: 40, excludedAgentWritten: 0, newPrompts: sinceMinute ? newPrompts : 0 };
    };
  }
  /** A python3 stand-in: save_goals records its goals file. */
  function fakePython(calls: Array<{ args: string[]; goals?: any }>) {
    return ((_command: string, args: string[]) => {
      const child: any = new EventEmitter();
      child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} }); child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
      // The interpreter probe (`python3 -c ...`): answer "Python 3.9+" without recording a script call.
      if (args.includes('-c')) {
        queueMicrotask(() => child.emit('close', 0));
        return child;
      }
      const call: { args: string[]; goals?: any } = { args };
      calls.push(call);
      queueMicrotask(() => {
        call.goals = JSON.parse(readFileSync(args[args.indexOf('--goals') + 1], 'utf8'));
        child.emit('close', 0);
      });
      return child;
    }) as any;
  }

  it('updates the saved goals from only the prompts typed since, and keeps the saved map', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-refresh-goals-'));
    try {
      const database = fixtureDatabase();
      saveGoals(database, new Date(NOW - 2 * DAY).toISOString());
      saveFocusArea(database);
      // A rule the last save put in the story comes back to the model with the saved goals.
      writeFileSync(join(dir, 'story.json'), JSON.stringify({ preferences: [{ preference: 'Ship daily.', when: '', kind: 'directive', supportCount: 2, source: 'owner-goals',
        quotes: [{ quote: 'ship it daily', at: new Date(NOW - 3 * DAY).toISOString() }] }, { preference: 'The story\'s own.', quotes: [] }] }));
      writeFileSync(join(dir, 'request-groups.json'), JSON.stringify({ version: 1, conversations: {}, groups: {}, ignored: { [key('a')]: 'not a goal' } }));
      let clock = NOW;
      const calls: Array<{ args: string[]; goals?: any }> = [], sinceMinutes: Array<string | null> = [];
      const task = buildRefreshTask({ localDeviceId: () => '', needs: { due: 0, ungrouped: 0, goalsStale: true, unplaced: 0, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => clock, spawnImpl: fakePython(calls), writeOwnerPrompts: fakeOwnerPrompts(3, sinceMinutes) });
      await task.prepare!();
      const prompts: string[] = [];
      const ask = async (prompt: string) => {
        prompts.push(prompt);
        // The agent takes five minutes; a prompt typed meanwhile is not in this export.
        clock += 5 * 60000;
        const previous = JSON.parse(readFileSync(/saved goals are in (\S+\.json)/.exec(prompt)![1], 'utf8'));
        expect(previous.focus_areas).toMatchObject([{ title: 'Cards', goal: 'Release cards people can read.', matches: 'fa_cards0000001' }]);
        expect(previous.asks).toMatchObject([{ title: 'Ship cards', focus_area: 'Cards' }]);
        expect(previous.rules).toEqual([{ when: '', then: 'Ship daily.', times_asked: 2, latest_at: new Date(NOW - 3 * DAY).toLocaleString('sv').slice(0, 16),
          evidence: [{ at: new Date(NOW - 3 * DAY).toLocaleString('sv').slice(0, 16), quote: 'ship it daily' }] }]);
        // The saved My Focus areas are supplied for the model's match judgment.
        const areas = JSON.parse(readFileSync(/saved in My Focus are in (\S+\.json)/.exec(prompt)![1], 'utf8'));
        expect(areas.map((area: any) => [area.focusAreaId, area.name])).toEqual([['fa_cards0000001', 'Cards']]);
        // The stubbed answer, in the new shape: a new area beside the matched one, an ask under it and a rule.
        return JSON.stringify({ ...previous,
          focus_areas: [{ ...previous.focus_areas[0], rank: 2 }, { rank: 1, title: 'Pricing', goal: 'A pricing page people trust.', matches: null, latest_at: '2026-10-01 10:00', times_asked: 1, evidence: [{ at: '2026-10-01 10:00', quote: 'pricing' }] }],
          asks: [...previous.asks, { rank: 2, title: 'Pricing page', focus_area: 'Pricing', latest_at: '2026-10-01 10:00', times_asked: 1, evidence: [{ at: '2026-10-01 10:00', quote: 'pricing' }] }] });
      };
      expect(await task.run(ask, 'codex')).toBe('goals updated.');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain('new-owner-prompts.md');
      expect(prompts[0]).toContain('3 prompts the owner typed since');
      expect(sinceMinutes).toEqual([new Date(NOW - 2 * DAY).toLocaleString('sv').slice(0, 16)]);
      expect(calls[0].goals).toMatchObject({ generated_at: new Date(NOW).toISOString(), source_prompt_count: 40,
        focus_areas: [{ title: 'Cards', rank: 2, matches: 'fa_cards0000001' }, { title: 'Pricing', matches: null }], asks: [{ title: 'Ship cards' }, { title: 'Pricing page', focus_area: 'Pricing' }], rules: [{ then: 'Ship daily.' }] });
      expect(calls[0].args.slice(calls[0].args.indexOf('--ledger-dir'), calls[0].args.indexOf('--ledger-dir') + 2)).toEqual(['--ledger-dir', dir]);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('an empty history saves an empty snapshot without any model call', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-refresh-empty-goals-'));
    try {
      const database = fixtureDatabase();
      writeFileSync(join(dir, 'request-groups.json'), JSON.stringify({ version: 1, conversations: {}, groups: {}, ignored: { [key('a')]: 'not a goal' } }));
      const calls: Array<{ args: string[]; goals?: any }> = [];
      const task = buildRefreshTask({ localDeviceId: () => '', needs: { due: 0, ungrouped: 0, goalsStale: true, unplaced: 0, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW, spawnImpl: fakePython(calls), writeOwnerPrompts: async (folder, sinceMinute) => ({ ...await fakeOwnerPrompts(0, [])(folder, sinceMinute), ownerPrompts: 0 }) });
      await task.prepare!();
      expect(await task.run(async () => { throw new Error('empty input must not call a model'); }, 'codex')).toBe('goals empty.');
      expect(calls[0].goals).toMatchObject({ generated_at: new Date(NOW).toISOString(), source_prompt_count: 0, focus_areas: [], asks: [], rules: [] });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('refreshes goals with python when python3 is not installed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-refresh-python-'));
    try {
      const database = fixtureDatabase();
      saveGoals(database, new Date(NOW - 2 * DAY).toISOString());
      writeFileSync(join(dir, 'request-groups.json'), JSON.stringify({ version: 1, conversations: {}, groups: {}, ignored: { [key('a')]: 'not a goal' } }));
      const calls: Array<{ args: string[]; goals?: any }> = [], sinceMinutes: Array<string | null> = [];
      const python = fakePython(calls);
      const scripts: string[] = [];
      let probes = 0;
      const spawnImpl = ((command: string, args: string[], spawnOptions: any) => {
        if (command !== 'python') throw Object.assign(new Error(`Executable not found: ${command}`), { code: 'ENOENT' });
        if (args.includes('-c')) probes++;
        else {
          scripts.push(command);
          expect(spawnOptions.env.PYTHONUTF8).toBe('1');
          expect(spawnOptions.env.CLAUDE_MEM_INTERNAL).toBe('1');
        }
        return python(command, args, spawnOptions);
      }) as any;
      const task = buildRefreshTask({ localDeviceId: () => '', needs: { due: 0, ungrouped: 0, goalsStale: true, unplaced: 0, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW, spawnImpl, writeOwnerPrompts: fakeOwnerPrompts(0, sinceMinutes) });
      await task.prepare!();
      expect(await task.run(async () => { throw new Error('no agent needed'); }, 'codex')).toBe('goals unchanged.');
      // The export runs in TypeScript; only save_goals.py goes through Python.
      expect(scripts).toEqual(['python']);
      expect(probes).toBe(1);
      expect(calls[0].args[0]).toEndWith('save_goals.py');
      expect(calls[0].goals).toMatchObject({ focus_areas: [{ title: 'Cards' }], asks: [{ title: 'Ship cards' }] });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('does not retry a failing save script with another interpreter', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-refresh-python-'));
    try {
      const database = fixtureDatabase();
      saveGoals(database, new Date(NOW - 2 * DAY).toISOString());
      writeFileSync(join(dir, 'request-groups.json'), JSON.stringify({ version: 1, conversations: {}, groups: {}, ignored: { [key('a')]: 'not a goal' } }));
      const scripts: Array<{ command: string; script: string }> = [];
      const spawnImpl = ((command: string, args: string[]) => {
        const child: any = new EventEmitter();
        child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
        child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
        const probe = args.includes('-c');
        queueMicrotask(() => {
          if (!probe) { scripts.push({ command, script: args[0] }); child.stderr.emit('data', 'save failed'); }
          child.emit('close', probe ? 0 : 7);
        });
        return child;
      }) as any;
      const task = buildRefreshTask({ localDeviceId: () => '', needs: { due: 0, ungrouped: 0, goalsStale: true, unplaced: 0, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW, spawnImpl, writeOwnerPrompts: fakeOwnerPrompts(0, []) });
      await task.prepare!();
      await expect(task.run(async () => { throw new Error('no agent needed'); }, 'codex')).rejects.toThrow('save_goals.py exited 7: save failed');
      expect(scripts).toHaveLength(1);
      expect(scripts[0].command).toBe('python3');
      expect(scripts[0].script).toEndWith('save_goals.py');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('with no new prompts, re-saves the saved goals without asking an agent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-refresh-goals-'));
    try {
      const database = fixtureDatabase();
      saveGoals(database, new Date(NOW - 2 * DAY).toISOString());
      writeFileSync(join(dir, 'request-groups.json'), JSON.stringify({ version: 1, conversations: {}, groups: {}, ignored: { [key('a')]: 'not a goal' } }));
      const calls: Array<{ args: string[]; goals?: any }> = [], sinceMinutes: Array<string | null> = [];
      const task = buildRefreshTask({ localDeviceId: () => '', needs: { due: 0, ungrouped: 0, goalsStale: true, unplaced: 0, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW, spawnImpl: fakePython(calls), writeOwnerPrompts: fakeOwnerPrompts(0, sinceMinutes) });
      await task.prepare!();
      expect(await task.run(async () => { throw new Error('no agent needed'); }, 'codex')).toBe('goals unchanged.');
      expect(calls[0].goals).toMatchObject({ generated_at: new Date(NOW).toISOString(), focus_areas: [{ title: 'Cards', rank: 1, matches: 'fa_cards0000001' }], asks: [{ title: 'Ship cards', rank: 1 }] });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('re-asks the model after a save refused before writing (exit 1), never after one that failed while writing (exit 3)', async () => {
    for (const [exits, expected] of [[[1, 0], 2], [[3], 1]] as const) {
      const dir = scratchDir('auto-refresh-save-retry');
      try {
        const database = fixtureDatabase();
        saveGoals(database, new Date(NOW - 2 * DAY).toISOString());
        writeFileSync(join(dir, 'request-groups.json'), JSON.stringify({ version: 1, conversations: {}, groups: {}, ignored: { [key('a')]: 'not a goal' } }));
        const codes = [...exits];
        const spawnImpl = ((_command: string, args: string[]) => {
          const child: any = new EventEmitter();
          child.stdout = Object.assign(new EventEmitter(), { setEncoding() {} });
          child.stderr = Object.assign(new EventEmitter(), { setEncoding() {} });
          const probe = args.includes('-c');
          const code = probe ? 0 : codes.shift()!;
          queueMicrotask(() => { if (code) child.stderr.emit('data', code === 3 ? 'failed after writing' : 'a quote is not the owner\'s words'); child.emit('close', code); });
          return child;
        }) as any;
        const task = buildRefreshTask({ localDeviceId: () => '', needs: { due: 0, ungrouped: 0, goalsStale: true, unplaced: 0, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW, spawnImpl, writeOwnerPrompts: fakeOwnerPrompts(2, []) });
        await task.prepare!();
        let asked = 0;
        const ask = async (prompt: string) => { asked++; return readFileSync(/saved goals are in (\S+\.json)/.exec(prompt)![1], 'utf8'); };
        if (expected === 2) expect(await task.run(ask, 'codex')).toBe('goals updated.');
        else await expect(task.run(ask, 'codex')).rejects.toThrow('save_goals.py exited 3: failed after writing');
        expect(asked).toBe(expected);
      } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });

  it('goals saved as priorities and open asks are sorted again with the three tests, even with nothing new typed', async () => {
    const dir = scratchDir('auto-refresh-resort');
    try {
      const database = fixtureDatabase();
      const write = database.prepare('INSERT INTO work_state_entries (project, list_name, fields, created_at_epoch) VALUES (?, ?, ?, ?)');
      write.run('owner', 'owner-goals', JSON.stringify({ human_summary: 'Ship the cards.', generated_at: new Date(NOW - 2 * DAY).toISOString() }), 1);
      write.run('owner', 'owner-goals', JSON.stringify({ task: 'Priority: Ship cards', status: 'todo', goal_kind: 'priority', rank: 1, title: 'Ship cards', evidence: '2026-10-01 10:00 | ship the cards' }), 2);
      write.run('owner', 'owner-goals', JSON.stringify({ task: 'Open ask: Never ask me twice', status: 'todo', goal_kind: 'open-ask', rank: 1, title: 'Never ask me twice', evidence: '2026-10-01 10:05 | never ask me twice' }), 3);
      writeFileSync(join(dir, 'request-groups.json'), JSON.stringify({ version: 1, conversations: {}, groups: {}, ignored: { [key('a')]: 'not a goal' } }));
      const calls: Array<{ args: string[]; goals?: any }> = [];
      const task = buildRefreshTask({ localDeviceId: () => '', needs: { due: 0, ungrouped: 0, goalsStale: true, unplaced: 0, needed: true }, reason: 'scheduled', dataDir: dir, ledgerDir: dir, pluginRoot: PLUGIN_ROOT, openDatabase: handle(database), now: () => NOW, spawnImpl: fakePython(calls), writeOwnerPrompts: fakeOwnerPrompts(0, []) });
      await task.prepare!();
      const prompts: string[] = [];
      const ask = async (prompt: string) => {
        prompts.push(prompt);
        const previous = JSON.parse(readFileSync(/saved goals are in (\S+\.json)/.exec(prompt)![1], 'utf8'));
        expect(previous.focus_areas).toMatchObject([{ title: 'Ship cards', goal: null, matches: null }]);
        expect(previous.asks).toMatchObject([{ title: 'Never ask me twice', focus_area: null }]);
        // The stubbed answer: the old priority is an ask under a new Cards area, and the old open ask is a rule.
        return JSON.stringify({ generated_at: previous.generated_at, human_summary: previous.human_summary,
          focus_areas: [{ rank: 1, title: 'Cards', goal: 'Release cards people can read.', matches: null, latest_at: '2026-10-01 10:00', times_asked: 1, evidence: previous.focus_areas[0].evidence }],
          asks: [{ rank: 1, title: 'Ship cards', focus_area: 'Cards', latest_at: '2026-10-01 10:00', times_asked: 1, evidence: previous.focus_areas[0].evidence }],
          rules: [{ when: '', then: 'Do not ask the owner the same question twice.', latest_at: '2026-10-01 10:05', times_asked: 1, evidence: previous.asks[0].evidence }] });
      };
      expect(await task.run(ask, 'codex')).toBe('goals updated.');
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain('Apply the three tests to every saved item again');
      expect(calls[0].goals).toMatchObject({ focus_areas: [{ title: 'Cards', matches: null }], asks: [{ title: 'Ship cards', focus_area: 'Cards' }], rules: [{ then: 'Do not ask the owner the same question twice.' }] });
      expect(calls[0].goals).not.toHaveProperty('priorities');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('automatic refresh timer', () => {
  it('a check that cannot read the database is logged, not thrown, and the timer keeps going', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auto-refresh-'));
    try {
      const logs: string[] = [];
      const worker = new AutoRefreshWorker({ localDeviceId: () => '', dir, openDatabase: () => { throw new Error('unable to open database file'); }, runJob: async () => ({ state: 'ok', agent: null, result: null, error: null }), log: (_level, message, data) => { logs.push(`${message}: ${data?.error}`); } });
      worker.start();
      await new Promise(resolve => setImmediate(resolve));
      worker.close();
      expect(logs).toEqual(['Work view refresh check failed: unable to open database file']);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
