'use strict';
// My notes: a private to-do list. A note is written, ticked as done (and can be put back), and every week the done notes move to the person's own Drive folder and leave the live sheet.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createCore } = require('../backend/Core.gs');
const { createMemoryEnv } = require('../docs/js/memory-env.js');

function boot() {
  let clock = Date.UTC(2026, 11, 7, 9, 0, 0);
  const env = createMemoryEnv({ now: () => clock, hashRounds: 5, settings: { AI_MAX_LEVEL: '2' } });
  const core = createCore(env);
  core.setup({ companyName: 'Acme', adminUsername: 'admin', adminPassword: 'Admin-pass-1' });
  const call = (action, token, p) => core.handle(Object.assign({ action, token }, p || {}));
  const a = call('login', null, { username: 'admin', password: 'Admin-pass-1' }).data;
  call('changePassword', a.token, { oldPassword: 'Admin-pass-1', newPassword: 'Admin-pass-2' });
  const A = call('login', null, { username: 'admin', password: 'Admin-pass-2' }).data.token;
  const t = call('adminSaveJobTitle', A, { title: 'Worker', level: 1 }).data.id;
  const mk = (u) => { call('adminSaveUser', A, { name: u.toUpperCase(), username: u, jobTitleId: t }); const l = call('login', null, { username: u, password: '1111' }).data; call('changePassword', l.token, { oldPassword: '1111', newPassword: u + '-pass-123' }); return call('login', null, { username: u, password: u + '-pass-123' }).data.token; };
  return { env, core, call, A, ann: mk('ann'), bob: mk('bob'), tick: (ms) => { clock += ms; }, rows: () => env.store.all('Notes') };
}

test('a new note appears on top; ticking it moves it to the done list; it can be put back', () => {
  const s = boot();
  const one = s.call('addNote', s.ann, { text: 'Call the supplier' }).data.note;
  s.tick(60000);
  s.call('addNote', s.ann, { text: 'Book the van' });
  let l = s.call('listNotes', s.ann).data;
  assert.deepEqual(l.open.map((n) => n.text), ['Book the van', 'Call the supplier']);
  assert.equal(l.done.length, 0);
  s.tick(1000);
  const done = s.call('doneNote', s.ann, { id: one.id }).data.note;
  assert.ok(done.doneAt > 0);
  l = s.call('listNotes', s.ann).data;
  assert.deepEqual(l.open.map((n) => n.text), ['Book the van']);
  assert.deepEqual(l.done.map((n) => n.text), ['Call the supplier']);
  s.call('doneNote', s.ann, { id: one.id, done: false });
  assert.equal(s.call('listNotes', s.ann).data.open.length, 2);
});

test('notes are private: nobody else (not even the administrator) sees, ticks or deletes them', () => {
  const s = boot();
  const n = s.call('addNote', s.ann, { text: 'Secret plan' }).data.note;
  assert.equal(s.call('listNotes', s.bob).data.open.length, 0);
  assert.equal(s.call('listNotes', s.A).data.open.length, 0);
  for (const action of ['doneNote', 'deleteNote']) { const r = s.call(action, s.bob, { id: n.id }); assert.equal(r.ok, false); assert.equal(r.code, 'NOT_FOUND'); }
  assert.equal(s.call('deleteNote', s.ann, { id: n.id }).ok, true);
  assert.equal(s.rows().length, 0);
});

test('an empty or very long note is refused; a signed-out caller is refused', () => {
  const s = boot();
  assert.equal(s.call('addNote', s.ann, { text: '   ' }).code, 'VALIDATION');
  assert.equal(s.call('addNote', s.ann, { text: 'x'.repeat(501) }).code, 'VALIDATION');
  assert.equal(s.call('listNotes', null).ok, false);
});

test('every week the done notes go to the person\'s Drive folder and leave the live sheet; open notes stay', () => {
  const s = boot();
  const a1 = s.call('addNote', s.ann, { text: 'Pay the bill' }).data.note, a2 = s.call('addNote', s.ann, { text: 'Water the plants' }).data.note;
  s.call('addNote', s.ann, { text: 'Still to do' });
  s.call('addNote', s.bob, { text: 'Bob\'s finished note' });
  s.call('doneNote', s.ann, { id: a1.id }); s.call('doneNote', s.ann, { id: a2.id });
  const bobNote = s.call('listNotes', s.bob).data.open[0]; s.call('doneNote', s.bob, { id: bobNote.id });
  const out = s.core.archiveNotes();
  assert.deepEqual({ people: out.people, notes: out.notes, failed: out.failed }, { people: 2, notes: 3, failed: 0 });
  assert.deepEqual(s.rows().map((n) => n.text), ['Still to do']);                                           // only the open note is left in the live sheet
  assert.equal(s.call('listNotes', s.ann).data.done.length, 0);
  const zips = s.env._folders, names = Object.keys(zips).filter((k) => /My notes/.test(k));
  assert.equal(names.length, 2);
  assert.ok(names.some((k) => /EPP_Task_Manager\/ANN\/My notes - 2026-12-07\.zip$/.test(k)));
  const ann = zips[names.find((k) => /\/ANN\//.test(k))];
  assert.match(ann.files['Notes.txt'], /Pay the bill/); assert.match(ann.files['Notes.txt'], /Water the plants/); assert.doesNotMatch(ann.files['Notes.txt'], /Still to do|Bob/);
  assert.equal(s.core.archiveNotes().notes, 0);                                                              // nothing left to move: a second run does nothing
});

test('if saving to Drive fails, no note is removed and the failure is in the audit log', () => {
  const s = boot();
  const n = s.call('addNote', s.ann, { text: 'Keep me safe' }).data.note; s.call('doneNote', s.ann, { id: n.id });
  const real = s.env.archive.saveZip; s.env.archive.saveZip = () => { throw new Error('Drive is down'); };
  const out = s.core.archiveNotes();
  assert.equal(out.failed, 1); assert.equal(out.notes, 0);
  assert.equal(s.rows().length, 1);
  assert.ok(s.env.store.all('AuditLog').some((a) => a.action === 'notes.archive.failed'));
  s.env.archive.saveZip = real;
  assert.equal(s.core.archiveNotes().notes, 1);                                                              // the next run moves it
});

test('notes are grouped by day: an unfinished note is still open on the next day, a ticked one stays on the day it was done', () => {
  const s = boot();
  const a = s.call('addNote', s.ann, { text: 'Send the invoice' }).data.note, b = s.call('addNote', s.ann, { text: 'Phone the driver' }).data.note;
  s.call('doneNote', s.ann, { id: b.id });
  let l = s.call('listNotes', s.ann).data;
  assert.equal(l.today, '2026-12-07');
  assert.equal(l.open[0].day, '2026-12-07');
  assert.equal(l.done[0].doneDay, '2026-12-07');
  s.tick(24 * 3600 * 1000);                                   // the next day: the open note carries over by itself
  l = s.call('listNotes', s.ann).data;
  assert.equal(l.today, '2026-12-08');
  assert.deepEqual(l.open.map((n) => [n.text, n.day]), [['Send the invoice', '2026-12-07']]);
  assert.equal(l.done[0].doneDay, '2026-12-07');
  const c = s.call('addNote', s.ann, { text: 'New today' }).data.note;
  assert.equal(c.day, '2026-12-08');
  s.call('doneNote', s.ann, { id: a.id });
  assert.equal(s.call('listNotes', s.ann).data.done.find((n) => n.id === a.id).doneDay, '2026-12-08');
});
